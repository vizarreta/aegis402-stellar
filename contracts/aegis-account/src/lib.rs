#![no_std]

use soroban_sdk::{
    auth::{Context, ContractContext, CustomAccountInterface},
    contract, contracterror, contractevent, contractimpl, contracttype,
    crypto::Hash,
    symbol_short, Address, Bytes, BytesN, Env, Symbol, TryFromVal, Vec,
};

const SECONDS_PER_DAY: u64 = 86_400;
const SECONDS_PER_MINUTE: u64 = 60;
const TTL_THRESHOLD: u32 = 17_280; // ~1 día en ledgers
const TTL_BUMP: u32 = 172_800; // ~10 días en ledgers

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum AegisError {
    VaultPaused = 1,
    InvalidSignature = 2,
    ActionNotAllowed = 3,
    MerchantNotAllowed = 4,
    ExceedsTxLimit = 5,
    ExceedsDailyLimit = 6,
    RateLimitExceeded = 7,
    InvalidTransferArgs = 8,
    InvalidPolicy = 9,
    AgentNotFound = 10,
    AgentRevoked = 11,
    SessionExpired = 12,
    TokenNotAllowed = 13,
    EmptyAuthContext = 14,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Role {
    Owner,
    Agent,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AuthSignature {
    pub role: Role,
    pub signer: BytesN<32>,
    pub signature: BytesN<64>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentPolicy {
    pub label: Symbol,
    pub max_per_tx: i128,
    pub daily_limit: i128,
    pub max_tx_per_minute: u32,
    /// Timestamp Unix en segundos; 0 significa sin expiración
    pub expires_at: u64,
    pub active: bool,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentSpendState {
    pub spent_today: i128,
    pub day_start: u64,
    pub tx_this_minute: u32,
    pub minute_start: u64,
    pub total_spent: i128,
    pub total_tx_count: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentView {
    pub key: BytesN<32>,
    pub policy: AgentPolicy,
    pub state: AgentSpendState,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultOverview {
    pub owner: BytesN<32>,
    pub paused: bool,
    pub agent_count: u32,
    pub total_approved_tx: u64,
    pub total_volume: i128,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Owner,
    Paused,
    AgentKeys,
    AgentPolicy(BytesN<32>),
    AgentState(BytesN<32>),
    Merchant(Address),
    Token(Address),
    TotalApprovedTx,
    TotalVolume,
}

// --- Eventos Soroban nativos para el indexador RPC ---

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PaymentApproved {
    #[topic]
    pub agent: BytesN<32>,
    pub label: Symbol,
    pub token: Address,
    pub merchant: Address,
    pub amount: i128,
    pub spent_today: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentConfigured {
    #[topic]
    pub agent: BytesN<32>,
    pub label: Symbol,
    pub max_per_tx: i128,
    pub daily_limit: i128,
    pub expires_at: u64,
    pub active: bool,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultPauseToggled {
    pub paused: bool,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AllowlistUpdated {
    #[topic]
    pub kind: Symbol,
    pub target: Address,
    pub allowed: bool,
}

fn bump_instance(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_BUMP);
}

#[contract]
pub struct AegisAccount;

#[contractimpl]
impl AegisAccount {
    /// Inicializa la bóveda con un Owner, el activo inicial permitido (ej. XLM SAC)
    /// y un primer agente registrado con su política y fecha de expiración.
    pub fn __constructor(
        env: Env,
        owner: BytesN<32>,
        default_token: Address,
        initial_agent: BytesN<32>,
        initial_label: Symbol,
        max_per_tx: i128,
        daily_limit: i128,
        max_tx_per_minute: u32,
        expires_at: u64,
    ) -> Result<(), AegisError> {
        if max_per_tx <= 0 || daily_limit < max_per_tx || max_tx_per_minute == 0 {
            return Err(AegisError::InvalidPolicy);
        }

        let store = env.storage().instance();
        let now = env.ledger().timestamp();

        store.set(&DataKey::Owner, &owner);
        store.set(&DataKey::Paused, &false);
        store.set(&DataKey::Token(default_token.clone()), &true);
        store.set(&DataKey::TotalApprovedTx, &0u64);
        store.set(&DataKey::TotalVolume, &0i128);

        let mut keys: Vec<BytesN<32>> = Vec::new(&env);
        keys.push_back(initial_agent.clone());
        store.set(&DataKey::AgentKeys, &keys);

        let policy = AgentPolicy {
            label: initial_label.clone(),
            max_per_tx,
            daily_limit,
            max_tx_per_minute,
            expires_at,
            active: true,
        };
        let state = AgentSpendState {
            spent_today: 0,
            day_start: now,
            tx_this_minute: 0,
            minute_start: now,
            total_spent: 0,
            total_tx_count: 0,
        };

        store.set(&DataKey::AgentPolicy(initial_agent.clone()), &policy);
        store.set(&DataKey::AgentState(initial_agent.clone()), &state);

        AllowlistUpdated {
            kind: symbol_short!("token"),
            target: default_token,
            allowed: true,
        }
        .publish(&env);

        AgentConfigured {
            agent: initial_agent,
            label: initial_label,
            max_per_tx,
            daily_limit,
            expires_at,
            active: true,
        }
        .publish(&env);

        bump_instance(&env);
        Ok(())
    }

    /// Registra o actualiza un agente en la flota (solo Role::Owner).
    pub fn upsert_agent(
        env: Env,
        agent: BytesN<32>,
        label: Symbol,
        max_per_tx: i128,
        daily_limit: i128,
        max_tx_per_minute: u32,
        expires_at: u64,
        active: bool,
    ) -> Result<(), AegisError> {
        env.current_contract_address().require_auth();

        if max_per_tx <= 0 || daily_limit < max_per_tx || max_tx_per_minute == 0 {
            return Err(AegisError::InvalidPolicy);
        }

        let store = env.storage().instance();
        let mut keys: Vec<BytesN<32>> = store
            .get(&DataKey::AgentKeys)
            .unwrap_or_else(|| Vec::new(&env));

        if !keys.contains(&agent) {
            keys.push_back(agent.clone());
            store.set(&DataKey::AgentKeys, &keys);
        }

        let policy = AgentPolicy {
            label: label.clone(),
            max_per_tx,
            daily_limit,
            max_tx_per_minute,
            expires_at,
            active,
        };
        store.set(&DataKey::AgentPolicy(agent.clone()), &policy);

        if !store.has(&DataKey::AgentState(agent.clone())) {
            let now = env.ledger().timestamp();
            let state = AgentSpendState {
                spent_today: 0,
                day_start: now,
                tx_this_minute: 0,
                minute_start: now,
                total_spent: 0,
                total_tx_count: 0,
            };
            store.set(&DataKey::AgentState(agent.clone()), &state);
        }

        AgentConfigured {
            agent,
            label,
            max_per_tx,
            daily_limit,
            expires_at,
            active,
        }
        .publish(&env);

        bump_instance(&env);
        Ok(())
    }

    /// Revoca o reactiva a un agente individual sin detener al resto de la flota (solo Owner).
    pub fn set_agent_active(env: Env, agent: BytesN<32>, active: bool) -> Result<(), AegisError> {
        env.current_contract_address().require_auth();

        let store = env.storage().instance();
        let mut policy: AgentPolicy = store
            .get(&DataKey::AgentPolicy(agent.clone()))
            .ok_or(AegisError::AgentNotFound)?;

        policy.active = active;
        store.set(&DataKey::AgentPolicy(agent.clone()), &policy);

        AgentConfigured {
            agent,
            label: policy.label,
            max_per_tx: policy.max_per_tx,
            daily_limit: policy.daily_limit,
            expires_at: policy.expires_at,
            active,
        }
        .publish(&env);

        bump_instance(&env);
        Ok(())
    }

    /// Agrega o revoca un comercio en la allowlist anti-prompt-injection (solo Owner).
    pub fn set_merchant(env: Env, merchant: Address, allowed: bool) {
        env.current_contract_address().require_auth();
        env.storage()
            .instance()
            .set(&DataKey::Merchant(merchant.clone()), &allowed);

        AllowlistUpdated {
            kind: symbol_short!("merchant"),
            target: merchant,
            allowed,
        }
        .publish(&env);

        bump_instance(&env);
    }

    /// Agrega o revoca un token SEP-41 / SAC permitido (XLM, USDC, EURC) (solo Owner).
    pub fn set_token_allowed(env: Env, token: Address, allowed: bool) {
        env.current_contract_address().require_auth();
        env.storage()
            .instance()
            .set(&DataKey::Token(token.clone()), &allowed);

        AllowlistUpdated {
            kind: symbol_short!("token"),
            target: token,
            allowed,
        }
        .publish(&env);

        bump_instance(&env);
    }

    /// Kill-Switch global: congela a TODOS los agentes al instante (solo Owner).
    pub fn set_paused(env: Env, paused: bool) {
        env.current_contract_address().require_auth();
        env.storage().instance().set(&DataKey::Paused, &paused);

        VaultPauseToggled { paused }.publish(&env);
        bump_instance(&env);
    }

    // --- Consultas de lectura ---

    pub fn get_overview(env: Env) -> VaultOverview {
        let store = env.storage().instance();
        let keys: Vec<BytesN<32>> = store
            .get(&DataKey::AgentKeys)
            .unwrap_or_else(|| Vec::new(&env));

        VaultOverview {
            owner: store.get(&DataKey::Owner).unwrap(),
            paused: store.get(&DataKey::Paused).unwrap_or(false),
            agent_count: keys.len(),
            total_approved_tx: store.get(&DataKey::TotalApprovedTx).unwrap_or(0),
            total_volume: store.get(&DataKey::TotalVolume).unwrap_or(0),
        }
    }

    pub fn get_agent(env: Env, agent: BytesN<32>) -> Result<AgentView, AegisError> {
        let store = env.storage().instance();
        let policy: AgentPolicy = store
            .get(&DataKey::AgentPolicy(agent.clone()))
            .ok_or(AegisError::AgentNotFound)?;
        let state: AgentSpendState = store
            .get(&DataKey::AgentState(agent.clone()))
            .ok_or(AegisError::AgentNotFound)?;

        Ok(AgentView {
            key: agent,
            policy,
            state,
        })
    }

    pub fn list_agents(env: Env) -> Vec<AgentView> {
        let store = env.storage().instance();
        let keys: Vec<BytesN<32>> = store
            .get(&DataKey::AgentKeys)
            .unwrap_or_else(|| Vec::new(&env));

        let mut out: Vec<AgentView> = Vec::new(&env);
        for k in keys.iter() {
            if let (Some(policy), Some(state)) = (
                store.get::<_, AgentPolicy>(&DataKey::AgentPolicy(k.clone())),
                store.get::<_, AgentSpendState>(&DataKey::AgentState(k.clone())),
            ) {
                out.push_back(AgentView {
                    key: k,
                    policy,
                    state,
                });
            }
        }
        out
    }

    pub fn is_merchant_allowed(env: Env, merchant: Address) -> bool {
        env.storage()
            .instance()
            .get(&DataKey::Merchant(merchant))
            .unwrap_or(false)
    }

    pub fn is_token_allowed(env: Env, token: Address) -> bool {
        env.storage()
            .instance()
            .get(&DataKey::Token(token))
            .unwrap_or(false)
    }
}

#[contractimpl]
impl CustomAccountInterface for AegisAccount {
    type Signature = AuthSignature;
    type Error = AegisError;

    fn __check_auth(
        env: Env,
        signature_payload: Hash<32>,
        signatures: AuthSignature,
        auth_contexts: Vec<Context>,
    ) -> Result<(), AegisError> {
        let store = env.storage().instance();
        let msg = Bytes::from_slice(&env, &signature_payload.to_array());

        match signatures.role {
            Role::Owner => {
                let owner_pk: BytesN<32> = store.get(&DataKey::Owner).unwrap();
                if signatures.signer != owner_pk {
                    return Err(AegisError::InvalidSignature);
                }
                env.crypto()
                    .ed25519_verify(&owner_pk, &msg, &signatures.signature);
                Ok(())
            }
            Role::Agent => {
                // 1. Kill-Switch global
                if store.get(&DataKey::Paused).unwrap_or(false) {
                    return Err(AegisError::VaultPaused);
                }

                // 2. Validar existencia, estado activo y expiración de la Session Key
                let agent_pk = signatures.signer.clone();
                let policy: AgentPolicy = store
                    .get(&DataKey::AgentPolicy(agent_pk.clone()))
                    .ok_or(AegisError::AgentNotFound)?;

                if !policy.active {
                    return Err(AegisError::AgentRevoked);
                }

                let now = env.ledger().timestamp();
                if policy.expires_at > 0 && now >= policy.expires_at {
                    return Err(AegisError::SessionExpired);
                }

                // 3. Verificar firma criptográfica Ed25519 del agente
                env.crypto()
                    .ed25519_verify(&agent_pk, &msg, &signatures.signature);

                if auth_contexts.is_empty() {
                    return Err(AegisError::EmptyAuthContext);
                }

                let mut state: AgentSpendState = store
                    .get(&DataKey::AgentState(agent_pk.clone()))
                    .ok_or(AegisError::AgentNotFound)?;

                // Reinicio automático de ventana diaria (24h) y por minuto (60s)
                if now.saturating_sub(state.day_start) >= SECONDS_PER_DAY {
                    state.spent_today = 0;
                    state.day_start = now;
                }
                if now.saturating_sub(state.minute_start) >= SECONDS_PER_MINUTE {
                    state.tx_this_minute = 0;
                    state.minute_start = now;
                }

                let self_addr = env.current_contract_address();
                let mut total_approved: u64 = store.get(&DataKey::TotalApprovedTx).unwrap_or(0);
                let mut total_volume: i128 = store.get(&DataKey::TotalVolume).unwrap_or(0);

                // 4. Inspeccionar cada contexto de autorización
                for ctx in auth_contexts.iter() {
                    let cctx: ContractContext = match ctx {
                        Context::Contract(c) => c,
                        _ => return Err(AegisError::ActionNotAllowed),
                    };

                    // Bloquea auto-modificación de políticas y cualquier método distinto de transfer
                    if cctx.contract == self_addr || cctx.fn_name != symbol_short!("transfer") {
                        return Err(AegisError::ActionNotAllowed);
                    }

                    // 5. Verificar allowlist de activo (ej. XLM, USDC, EURC)
                    let token_ok: bool = store
                        .get(&DataKey::Token(cctx.contract.clone()))
                        .unwrap_or(false);
                    if !token_ok {
                        return Err(AegisError::TokenNotAllowed);
                    }

                    // Extraer transfer(from, to, amount)
                    if cctx.args.len() != 3 {
                        return Err(AegisError::InvalidTransferArgs);
                    }
                    let from = Address::try_from_val(&env, &cctx.args.get(0).unwrap())
                        .map_err(|_| AegisError::InvalidTransferArgs)?;
                    let to = Address::try_from_val(&env, &cctx.args.get(1).unwrap())
                        .map_err(|_| AegisError::InvalidTransferArgs)?;
                    let amount = i128::try_from_val(&env, &cctx.args.get(2).unwrap())
                        .map_err(|_| AegisError::InvalidTransferArgs)?;

                    if from != self_addr || amount <= 0 {
                        return Err(AegisError::InvalidTransferArgs);
                    }

                    // 6. Allowlist de comercios (detiene prompt injection)
                    let merchant_ok: bool = store
                        .get(&DataKey::Merchant(to.clone()))
                        .unwrap_or(false);
                    if !merchant_ok {
                        return Err(AegisError::MerchantNotAllowed);
                    }

                    // 7. Límites por transacción, presupuesto diario y rate limit por minuto
                    if amount > policy.max_per_tx {
                        return Err(AegisError::ExceedsTxLimit);
                    }

                    let next_daily = state
                        .spent_today
                        .checked_add(amount)
                        .ok_or(AegisError::ExceedsDailyLimit)?;
                    if next_daily > policy.daily_limit {
                        return Err(AegisError::ExceedsDailyLimit);
                    }

                    let next_minute_tx = state
                        .tx_this_minute
                        .checked_add(1)
                        .ok_or(AegisError::RateLimitExceeded)?;
                    if next_minute_tx > policy.max_tx_per_minute {
                        return Err(AegisError::RateLimitExceeded);
                    }

                    state.spent_today = next_daily;
                    state.tx_this_minute = next_minute_tx;
                    state.total_spent = state.total_spent.saturating_add(amount);
                    state.total_tx_count = state.total_tx_count.saturating_add(1);
                    total_approved = total_approved.saturating_add(1);
                    total_volume = total_volume.saturating_add(amount);

                    PaymentApproved {
                        agent: agent_pk.clone(),
                        label: policy.label.clone(),
                        token: cctx.contract.clone(),
                        merchant: to,
                        amount,
                        spent_today: state.spent_today,
                    }
                    .publish(&env);
                }

                store.set(&DataKey::AgentState(agent_pk), &state);
                store.set(&DataKey::TotalApprovedTx, &total_approved);
                store.set(&DataKey::TotalVolume, &total_volume);
                bump_instance(&env);

                Ok(())
            }
        }
    }
}

#[cfg(test)]
mod test;

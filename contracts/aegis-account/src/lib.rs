#![no_std]

use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contracterror, contractimpl, contracttype,
    crypto::Hash,
    symbol_short, Address, Bytes, BytesN, Env, TryFromVal, Vec,
};

const SECONDS_PER_DAY: u64 = 86_400;
const SECONDS_PER_MINUTE: u64 = 60;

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
    pub signature: BytesN<64>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Policy {
    pub max_per_tx: i128,
    pub daily_limit: i128,
    pub max_tx_per_minute: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SpendState {
    pub day_start: u64,
    pub spent_today: i128,
    pub minute_start: u64,
    pub tx_this_minute: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultStatus {
    pub owner: BytesN<32>,
    pub agent: BytesN<32>,
    pub paused: bool,
    pub policy: Policy,
    pub state: SpendState,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Owner,
    Agent,
    Policy,
    SpendState,
    Paused,
    Merchant(Address),
}

#[contract]
pub struct AegisAccount;

#[contractimpl]
impl AegisAccount {
    /// Inicializa la bóveda inteligente al desplegarla.
    pub fn __constructor(
        env: Env,
        owner: BytesN<32>,
        agent: BytesN<32>,
        max_per_tx: i128,
        daily_limit: i128,
        max_tx_per_minute: u32,
    ) -> Result<(), AegisError> {
        if max_per_tx <= 0 || daily_limit <= 0 || max_per_tx > daily_limit || max_tx_per_minute == 0
        {
            return Err(AegisError::InvalidPolicy);
        }

        let now = env.ledger().timestamp();
        let storage = env.storage().instance();

        storage.set(&DataKey::Owner, &owner);
        storage.set(&DataKey::Agent, &agent);
        storage.set(&DataKey::Paused, &false);
        storage.set(
            &DataKey::Policy,
            &Policy {
                max_per_tx,
                daily_limit,
                max_tx_per_minute,
            },
        );
        storage.set(
            &DataKey::SpendState,
            &SpendState {
                day_start: now,
                spent_today: 0,
                minute_start: now,
                tx_this_minute: 0,
            },
        );

        Ok(())
    }

    /// Actualiza límites de gasto (solo Owner vía require_auth).
    pub fn set_policy(
        env: Env,
        max_per_tx: i128,
        daily_limit: i128,
        max_tx_per_minute: u32,
    ) -> Result<(), AegisError> {
        env.current_contract_address().require_auth();

        if max_per_tx <= 0 || daily_limit <= 0 || max_per_tx > daily_limit || max_tx_per_minute == 0
        {
            return Err(AegisError::InvalidPolicy);
        }

        env.storage().instance().set(
            &DataKey::Policy,
            &Policy {
                max_per_tx,
                daily_limit,
                max_tx_per_minute,
            },
        );
        Ok(())
    }

    /// Agrega o remueve un comercio de la allowlist (solo Owner).
    pub fn set_merchant(env: Env, merchant: Address, allowed: bool) {
        env.current_contract_address().require_auth();
        env.storage()
            .instance()
            .set(&DataKey::Merchant(merchant), &allowed);
    }

    /// Kill-Switch instantáneo: congela o reactiva al agente (solo Owner).
    pub fn set_paused(env: Env, paused: bool) {
        env.current_contract_address().require_auth();
        env.storage().instance().set(&DataKey::Paused, &paused);
    }

    /// Rota la Session Key del agente (solo Owner).
    pub fn rotate_agent(env: Env, new_agent: BytesN<32>) {
        env.current_contract_address().require_auth();
        env.storage().instance().set(&DataKey::Agent, &new_agent);
    }

    /// Lectura de estado completo para el dashboard y pruebas.
    pub fn get_status(env: Env) -> VaultStatus {
        let storage = env.storage().instance();
        VaultStatus {
            owner: storage.get(&DataKey::Owner).unwrap(),
            agent: storage.get(&DataKey::Agent).unwrap(),
            paused: storage.get(&DataKey::Paused).unwrap_or(false),
            policy: storage.get(&DataKey::Policy).unwrap(),
            state: storage.get(&DataKey::SpendState).unwrap(),
        }
    }

    /// Verifica si un comercio está en la allowlist.
    pub fn is_merchant_allowed(env: Env, merchant: Address) -> bool {
        env.storage()
            .instance()
            .get(&DataKey::Merchant(merchant))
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
        signatures: Self::Signature,
        auth_contexts: Vec<Context>,
    ) -> Result<(), Self::Error> {
        let storage = env.storage().instance();
        let payload_bytes = Bytes::from_slice(&env, &signature_payload.to_array());

        match signatures.role {
            Role::Owner => {
                let owner_pk: BytesN<32> = storage.get(&DataKey::Owner).unwrap();
                env.crypto()
                    .ed25519_verify(&owner_pk, &payload_bytes, &signatures.signature);
                Ok(())
            }
            Role::Agent => {
                // 1. Kill-Switch
                if storage.get(&DataKey::Paused).unwrap_or(false) {
                    return Err(AegisError::VaultPaused);
                }

                // 2. Verificar firma criptográfica del agente
                let agent_pk: BytesN<32> = storage.get(&DataKey::Agent).unwrap();
                env.crypto()
                    .ed25519_verify(&agent_pk, &payload_bytes, &signatures.signature);

                let policy: Policy = storage.get(&DataKey::Policy).unwrap();
                let mut state: SpendState = storage.get(&DataKey::SpendState).unwrap();
                let now = env.ledger().timestamp();

                // Reiniciar ventana diaria si pasaron 24h
                if now >= state.day_start.saturating_add(SECONDS_PER_DAY) {
                    state.day_start = now;
                    state.spent_today = 0;
                }

                // Reiniciar ventana de rate limit si pasaron 60s
                if now >= state.minute_start.saturating_add(SECONDS_PER_MINUTE) {
                    state.minute_start = now;
                    state.tx_this_minute = 0;
                }

                let self_addr = env.current_contract_address();

                // 3. Inspeccionar cada operación que el agente intenta autorizar
                for context in auth_contexts.iter() {
                    let Context::Contract(ctx) = context else {
                        return Err(AegisError::ActionNotAllowed);
                    };

                    // El agente jamás puede modificar su propia cuenta/política
                    if ctx.contract == self_addr {
                        return Err(AegisError::ActionNotAllowed);
                    }

                    // Solo permitimos llamadas `transfer(from, to, amount)` de tokens SEP-41 / SAC
                    if ctx.fn_name != symbol_short!("transfer") || ctx.args.len() < 3 {
                        return Err(AegisError::ActionNotAllowed);
                    }

                    let to_val = ctx.args.get(1).ok_or(AegisError::InvalidTransferArgs)?;
                    let amount_val = ctx.args.get(2).ok_or(AegisError::InvalidTransferArgs)?;

                    let to = Address::try_from_val(&env, &to_val)
                        .map_err(|_| AegisError::InvalidTransferArgs)?;
                    let amount = i128::try_from_val(&env, &amount_val)
                        .map_err(|_| AegisError::InvalidTransferArgs)?;

                    if amount <= 0 {
                        return Err(AegisError::InvalidTransferArgs);
                    }

                    // 4. Validar allowlist de comercios
                    let allowed: bool = storage
                        .get(&DataKey::Merchant(to.clone()))
                        .unwrap_or(false);
                    if !allowed {
                        return Err(AegisError::MerchantNotAllowed);
                    }

                    // 5. Validar tope por transacción
                    if amount > policy.max_per_tx {
                        return Err(AegisError::ExceedsTxLimit);
                    }

                    // 6. Validar presupuesto diario
                    let new_daily = state
                        .spent_today
                        .checked_add(amount)
                        .ok_or(AegisError::ExceedsDailyLimit)?;
                    if new_daily > policy.daily_limit {
                        return Err(AegisError::ExceedsDailyLimit);
                    }

                    // 7. Validar rate limit (anti-loop infinito)
                    let new_tx_count = state
                        .tx_this_minute
                        .checked_add(1)
                        .ok_or(AegisError::RateLimitExceeded)?;
                    if new_tx_count > policy.max_tx_per_minute {
                        return Err(AegisError::RateLimitExceeded);
                    }

                    state.spent_today = new_daily;
                    state.tx_this_minute = new_tx_count;
                }

                storage.set(&DataKey::SpendState, &state);
                Ok(())
            }
        }
    }
}

#[cfg(test)]
mod test;

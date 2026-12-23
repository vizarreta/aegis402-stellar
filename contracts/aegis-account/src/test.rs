#![cfg(test)]

use crate::{AegisAccount, AegisAccountClient, AegisError, AuthSignature, Role};
use ed25519_dalek::{Signer, SigningKey};
use soroban_sdk::{
    auth::{Context, ContractContext},
    symbol_short,
    testutils::{Address as _, Ledger},
    vec, Address, Bytes, BytesN, Env, IntoVal,
};

struct TestFixture {
    env: Env,
    contract_id: Address,
    owner_sk: SigningKey,
    research_sk: SigningKey,
    trading_sk: SigningKey,
    xlm_token: Address,
    rogue_token: Address,
    approved_merchant: Address,
    malicious_merchant: Address,
}

impl TestFixture {
    fn client(&self) -> AegisAccountClient<'_> {
        AegisAccountClient::new(&self.env, &self.contract_id)
    }

    fn pk(&self, sk: &SigningKey) -> BytesN<32> {
        BytesN::from_array(&self.env, sk.verifying_key().as_bytes())
    }
}

fn setup() -> TestFixture {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().with_mut(|li| {
        li.timestamp = 1_700_000_000;
    });

    let owner_sk = SigningKey::from_bytes(&[1u8; 32]);
    let research_sk = SigningKey::from_bytes(&[2u8; 32]);
    let trading_sk = SigningKey::from_bytes(&[3u8; 32]);

    let owner_pk = BytesN::from_array(&env, owner_sk.verifying_key().as_bytes());
    let research_pk = BytesN::from_array(&env, research_sk.verifying_key().as_bytes());

    let xlm_token = Address::generate(&env);
    let rogue_token = Address::generate(&env);
    let approved_merchant = Address::generate(&env);
    let malicious_merchant = Address::generate(&env);

    // Agente inicial "research": max 5 XLM/tx, 12 XLM/día, 2 tx/min, expira en 2 días
    let contract_id = env.register(
        AegisAccount,
        (
            &owner_pk,
            &xlm_token,
            &research_pk,
            &symbol_short!("research"),
            50_000_000i128,
            120_000_000i128,
            2u32,
            1_700_000_000u64 + 172_800,
        ),
    );

    let fixture = TestFixture {
        env,
        contract_id,
        owner_sk,
        research_sk,
        trading_sk,
        xlm_token,
        rogue_token,
        approved_merchant,
        malicious_merchant,
    };

    fixture
        .client()
        .set_merchant(&fixture.approved_merchant, &true);

    fixture
}

fn sign_payload(env: &Env, sk: &SigningKey, role: Role, seed: &[u8]) -> (BytesN<32>, AuthSignature) {
    let payload_hash = env.crypto().sha256(&Bytes::from_slice(env, seed));
    let raw_bytes = payload_hash.to_array();
    let sig = sk.sign(&raw_bytes);
    (
        BytesN::from_array(env, &raw_bytes),
        AuthSignature {
            role,
            signer: BytesN::from_array(env, sk.verifying_key().as_bytes()),
            signature: BytesN::from_array(env, &sig.to_bytes()),
        },
    )
}

fn transfer_ctx(env: &Env, token: &Address, from: &Address, to: &Address, amount: i128) -> Context {
    Context::Contract(ContractContext {
        contract: token.clone(),
        fn_name: symbol_short!("transfer"),
        args: vec![
            env,
            from.into_val(env),
            to.into_val(env),
            amount.into_val(env),
        ],
    })
}

#[test]
fn test_valid_agent_payment_updates_counters() {
    let f = setup();
    let (payload, sig) = sign_payload(&f.env, &f.research_sk, Role::Agent, b"tx-valid-1");
    let contexts = vec![
        &f.env,
        transfer_ctx(&f.env, &f.xlm_token, &f.contract_id, &f.approved_merchant, 20_000_000),
    ];

    let res = f.env.try_invoke_contract_check_auth::<AegisError>(
        &f.contract_id,
        &payload,
        sig.into_val(&f.env),
        &contexts,
    );
    assert!(res.is_ok());

    let view = f.client().get_agent(&f.pk(&f.research_sk));
    assert_eq!(view.state.spent_today, 20_000_000);
    assert_eq!(view.state.total_spent, 20_000_000);
    assert_eq!(view.state.total_tx_count, 1);

    let overview = f.client().get_overview();
    assert_eq!(overview.total_approved_tx, 1);
    assert_eq!(overview.total_volume, 20_000_000);
}

#[test]
fn test_prompt_injection_unapproved_merchant_blocked() {
    let f = setup();
    let (payload, sig) = sign_payload(&f.env, &f.research_sk, Role::Agent, b"tx-injection");
    let contexts = vec![
        &f.env,
        transfer_ctx(&f.env, &f.xlm_token, &f.contract_id, &f.malicious_merchant, 10_000_000),
    ];

    let res = f.env.try_invoke_contract_check_auth::<AegisError>(
        &f.contract_id,
        &payload,
        sig.into_val(&f.env),
        &contexts,
    );
    assert_eq!(res, Err(Ok(AegisError::MerchantNotAllowed)));
}

#[test]
fn test_unapproved_token_blocked_then_allowed() {
    let f = setup();
    let contexts = vec![
        &f.env,
        transfer_ctx(&f.env, &f.rogue_token, &f.contract_id, &f.approved_merchant, 10_000_000),
    ];

    let (p1, s1) = sign_payload(&f.env, &f.research_sk, Role::Agent, b"token-bad");
    let res1 = f.env.try_invoke_contract_check_auth::<AegisError>(
        &f.contract_id,
        &p1,
        s1.into_val(&f.env),
        &contexts,
    );
    assert_eq!(res1, Err(Ok(AegisError::TokenNotAllowed)));

    // Owner habilita el segundo token (ej. USDC SAC)
    f.client().set_token_allowed(&f.rogue_token, &true);
    let (p2, s2) = sign_payload(&f.env, &f.research_sk, Role::Agent, b"token-ok");
    let res2 = f.env.try_invoke_contract_check_auth::<AegisError>(
        &f.contract_id,
        &p2,
        s2.into_val(&f.env),
        &contexts,
    );
    assert!(res2.is_ok());
}

#[test]
fn test_exceeds_per_tx_limit_blocked() {
    let f = setup();
    let (payload, sig) = sign_payload(&f.env, &f.research_sk, Role::Agent, b"tx-over");
    let contexts = vec![
        &f.env,
        transfer_ctx(&f.env, &f.xlm_token, &f.contract_id, &f.approved_merchant, 60_000_000),
    ];

    let res = f.env.try_invoke_contract_check_auth::<AegisError>(
        &f.contract_id,
        &payload,
        sig.into_val(&f.env),
        &contexts,
    );
    assert_eq!(res, Err(Ok(AegisError::ExceedsTxLimit)));
}

#[test]
fn test_rate_limit_blocks_loop_and_resets_after_60s() {
    let f = setup();
    let contexts = vec![
        &f.env,
        transfer_ctx(&f.env, &f.xlm_token, &f.contract_id, &f.approved_merchant, 10_000_000),
    ];

    for seed in [b"r-1".as_slice(), b"r-2".as_slice()] {
        let (p, s) = sign_payload(&f.env, &f.research_sk, Role::Agent, seed);
        assert!(f
            .env
            .try_invoke_contract_check_auth::<AegisError>(&f.contract_id, &p, s.into_val(&f.env), &contexts)
            .is_ok());
    }

    let (p3, s3) = sign_payload(&f.env, &f.research_sk, Role::Agent, b"r-3");
    assert_eq!(
        f.env.try_invoke_contract_check_auth::<AegisError>(&f.contract_id, &p3, s3.into_val(&f.env), &contexts),
        Err(Ok(AegisError::RateLimitExceeded))
    );

    f.env.ledger().with_mut(|li| li.timestamp += 61);
    let (p4, s4) = sign_payload(&f.env, &f.research_sk, Role::Agent, b"r-4");
    assert!(f
        .env
        .try_invoke_contract_check_auth::<AegisError>(&f.contract_id, &p4, s4.into_val(&f.env), &contexts)
        .is_ok());
}

#[test]
fn test_daily_budget_exceeded_and_resets_after_24h() {
    let f = setup();
    let contexts = vec![
        &f.env,
        transfer_ctx(&f.env, &f.xlm_token, &f.contract_id, &f.approved_merchant, 50_000_000),
    ];

    for seed in [b"d-1".as_slice(), b"d-2".as_slice()] {
        let (p, s) = sign_payload(&f.env, &f.research_sk, Role::Agent, seed);
        assert!(f
            .env
            .try_invoke_contract_check_auth::<AegisError>(&f.contract_id, &p, s.into_val(&f.env), &contexts)
            .is_ok());
    }

    f.env.ledger().with_mut(|li| li.timestamp += 120);
    let (p3, s3) = sign_payload(&f.env, &f.research_sk, Role::Agent, b"d-3");
    assert_eq!(
        f.env.try_invoke_contract_check_auth::<AegisError>(&f.contract_id, &p3, s3.into_val(&f.env), &contexts),
        Err(Ok(AegisError::ExceedsDailyLimit))
    );

    f.env.ledger().with_mut(|li| li.timestamp += 86_400);
    let (p4, s4) = sign_payload(&f.env, &f.research_sk, Role::Agent, b"d-4");
    assert!(f
        .env
        .try_invoke_contract_check_auth::<AegisError>(&f.contract_id, &p4, s4.into_val(&f.env), &contexts)
        .is_ok());
}

#[test]
fn test_session_expiration_blocks_agent_automatically() {
    let f = setup();
    // Avanzar más allá del expires_at (2 días + 1s)
    f.env.ledger().with_mut(|li| li.timestamp += 172_801);

    let (p, s) = sign_payload(&f.env, &f.research_sk, Role::Agent, b"expired-tx");
    let contexts = vec![
        &f.env,
        transfer_ctx(&f.env, &f.xlm_token, &f.contract_id, &f.approved_merchant, 10_000_000),
    ];

    let res = f.env.try_invoke_contract_check_auth::<AegisError>(
        &f.contract_id,
        &p,
        s.into_val(&f.env),
        &contexts,
    );
    assert_eq!(res, Err(Ok(AegisError::SessionExpired)));
}

#[test]
fn test_multi_agent_isolation_and_individual_revocation() {
    let f = setup();

    // Registrar un segundo agente "trading" con mayor tope (10 XLM/tx, 30 XLM/día)
    f.client().upsert_agent(
        &f.pk(&f.trading_sk),
        &symbol_short!("trading"),
        &100_000_000,
        &300_000_000,
        &5,
        &0,
        &true,
    );
    assert_eq!(f.client().list_agents().len(), 2);

    // "trading" puede pagar 8 XLM, mientras "research" tiene tope de 5 XLM
    let ctx_8 = vec![
        &f.env,
        transfer_ctx(&f.env, &f.xlm_token, &f.contract_id, &f.approved_merchant, 80_000_000),
    ];
    let (p_tr, s_tr) = sign_payload(&f.env, &f.trading_sk, Role::Agent, b"tr-8");
    assert!(f
        .env
        .try_invoke_contract_check_auth::<AegisError>(&f.contract_id, &p_tr, s_tr.into_val(&f.env), &ctx_8)
        .is_ok());

    // Revocar solo a "research": "research" queda bloqueado pero "trading" sigue operando
    f.client().set_agent_active(&f.pk(&f.research_sk), &false);

    let ctx_1 = vec![
        &f.env,
        transfer_ctx(&f.env, &f.xlm_token, &f.contract_id, &f.approved_merchant, 10_000_000),
    ];
    let (p_res, s_res) = sign_payload(&f.env, &f.research_sk, Role::Agent, b"res-revoked");
    assert_eq!(
        f.env.try_invoke_contract_check_auth::<AegisError>(&f.contract_id, &p_res, s_res.into_val(&f.env), &ctx_1),
        Err(Ok(AegisError::AgentRevoked))
    );

    let (p_tr2, s_tr2) = sign_payload(&f.env, &f.trading_sk, Role::Agent, b"tr-still-ok");
    assert!(f
        .env
        .try_invoke_contract_check_auth::<AegisError>(&f.contract_id, &p_tr2, s_tr2.into_val(&f.env), &ctx_1)
        .is_ok());
}

#[test]
fn test_unregistered_agent_rejected() {
    let f = setup();
    let (p, s) = sign_payload(&f.env, &f.trading_sk, Role::Agent, b"unknown-agent");
    let contexts = vec![
        &f.env,
        transfer_ctx(&f.env, &f.xlm_token, &f.contract_id, &f.approved_merchant, 10_000_000),
    ];
    assert_eq!(
        f.env.try_invoke_contract_check_auth::<AegisError>(&f.contract_id, &p, s.into_val(&f.env), &contexts),
        Err(Ok(AegisError::AgentNotFound))
    );
}

#[test]
fn test_global_kill_switch_blocks_agents_but_owner_retains_control() {
    let f = setup();
    f.client().set_paused(&true);

    let contexts = vec![
        &f.env,
        transfer_ctx(&f.env, &f.xlm_token, &f.contract_id, &f.approved_merchant, 10_000_000),
    ];

    let (p_a, s_a) = sign_payload(&f.env, &f.research_sk, Role::Agent, b"pause-a");
    assert_eq!(
        f.env.try_invoke_contract_check_auth::<AegisError>(&f.contract_id, &p_a, s_a.into_val(&f.env), &contexts),
        Err(Ok(AegisError::VaultPaused))
    );

    let (p_o, s_o) = sign_payload(&f.env, &f.owner_sk, Role::Owner, b"pause-o");
    assert!(f
        .env
        .try_invoke_contract_check_auth::<AegisError>(&f.contract_id, &p_o, s_o.into_val(&f.env), &contexts)
        .is_ok());
}

#[test]
fn test_agent_cannot_modify_own_policy() {
    let f = setup();
    let (p, s) = sign_payload(&f.env, &f.research_sk, Role::Agent, b"self-mod");
    let self_ctx = vec![
        &f.env,
        Context::Contract(ContractContext {
            contract: f.contract_id.clone(),
            fn_name: symbol_short!("set_pause"),
            args: vec![&f.env, false.into_val(&f.env)],
        }),
    ];

    assert_eq!(
        f.env.try_invoke_contract_check_auth::<AegisError>(&f.contract_id, &p, s.into_val(&f.env), &self_ctx),
        Err(Ok(AegisError::ActionNotAllowed))
    );
}

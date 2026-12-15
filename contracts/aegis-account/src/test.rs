#![cfg(test)]

use crate::{AegisAccount, AegisAccountClient, AegisError, AuthSignature, Role};
use ed25519_dalek::{Signer, SigningKey};
use soroban_sdk::{
    auth::{Context, ContractContext},
    symbol_short,
    testutils::{Address as _, Ledger},
    vec, Address, Bytes, BytesN, Env, IntoVal,
};

struct TestFixture<'a> {
    env: Env,
    contract_id: Address,
    client: AegisAccountClient<'a>,
    owner_sk: SigningKey,
    agent_sk: SigningKey,
    token_id: Address,
    approved_merchant: Address,
    malicious_merchant: Address,
}

fn setup() -> TestFixture<'static> {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().with_mut(|li| {
        li.timestamp = 1_700_000_000;
    });

    let owner_sk = SigningKey::from_bytes(&[1u8; 32]);
    let agent_sk = SigningKey::from_bytes(&[2u8; 32]);

    let owner_pk = BytesN::from_array(&env, owner_sk.verifying_key().as_bytes());
    let agent_pk = BytesN::from_array(&env, agent_sk.verifying_key().as_bytes());

    // Política de prueba (en stroops / 7 decimales: 1 USDC = 10_000_000):
    // - max_per_tx: 0.50 USDC (5_000_000)
    // - daily_limit: 1.20 USDC (12_000_000)
    // - max_tx_per_minute: 2 pagos/min
    let contract_id = env.register(
        AegisAccount,
        (&owner_pk, &agent_pk, 5_000_000i128, 12_000_000i128, 2u32),
    );
    let client = AegisAccountClient::new(&env, &contract_id);

    let token_id = Address::generate(&env);
    let approved_merchant = Address::generate(&env);
    let malicious_merchant = Address::generate(&env);

    client.set_merchant(&approved_merchant, &true);

    // Extiende el lifetime solo para el helper de test
    let client_static: AegisAccountClient<'static> = unsafe { core::mem::transmute(client) };

    TestFixture {
        env,
        contract_id,
        client: client_static,
        owner_sk,
        agent_sk,
        token_id,
        approved_merchant,
        malicious_merchant,
    }
}

fn sign_payload(env: &Env, sk: &SigningKey, role: Role, seed: &[u8]) -> (BytesN<32>, AuthSignature) {
    let payload_hash = env.crypto().sha256(&Bytes::from_slice(env, seed));
    let raw_bytes = payload_hash.to_array();
    let sig = sk.sign(&raw_bytes);
    (
        BytesN::from_array(env, &raw_bytes),
        AuthSignature {
            role,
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
fn test_valid_agent_payment_succeeds() {
    let f = setup();
    let (payload, sig) = sign_payload(&f.env, &f.agent_sk, Role::Agent, b"tx-valid-1");
    let contexts = vec![
        &f.env,
        transfer_ctx(&f.env, &f.token_id, &f.contract_id, &f.approved_merchant, 4_000_000),
    ];

    let res = f.env.try_invoke_contract_check_auth::<AegisError>(
        &f.contract_id,
        &payload,
        sig.into_val(&f.env),
        &contexts,
    );
    assert!(res.is_ok());

    let status = f.client.get_status();
    assert_eq!(status.state.spent_today, 4_000_000);
    assert_eq!(status.state.tx_this_minute, 1);
}

#[test]
fn test_prompt_injection_unapproved_merchant_blocked() {
    let f = setup();
    let (payload, sig) = sign_payload(&f.env, &f.agent_sk, Role::Agent, b"tx-injection");
    let contexts = vec![
        &f.env,
        transfer_ctx(&f.env, &f.token_id, &f.contract_id, &f.malicious_merchant, 1_000_000),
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
fn test_exceeds_per_tx_limit_blocked() {
    let f = setup();
    let (payload, sig) = sign_payload(&f.env, &f.agent_sk, Role::Agent, b"tx-over-limit");
    // 0.60 USDC > 0.50 USDC max_per_tx
    let contexts = vec![
        &f.env,
        transfer_ctx(&f.env, &f.token_id, &f.contract_id, &f.approved_merchant, 6_000_000),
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
fn test_infinite_loop_rate_limit_blocked_and_resets() {
    let f = setup();
    let contexts = vec![
        &f.env,
        transfer_ctx(&f.env, &f.token_id, &f.contract_id, &f.approved_merchant, 1_000_000),
    ];

    // Pago 1 y 2 dentro del mismo minuto: pasan
    for seed in [b"loop-1".as_slice(), b"loop-2".as_slice()] {
        let (payload, sig) = sign_payload(&f.env, &f.agent_sk, Role::Agent, seed);
        let res = f.env.try_invoke_contract_check_auth::<AegisError>(
            &f.contract_id,
            &payload,
            sig.into_val(&f.env),
            &contexts,
        );
        assert!(res.is_ok());
    }

    // Pago 3 en el mismo minuto: bloqueado por rate limit
    let (payload3, sig3) = sign_payload(&f.env, &f.agent_sk, Role::Agent, b"loop-3");
    let res3 = f.env.try_invoke_contract_check_auth::<AegisError>(
        &f.contract_id,
        &payload3,
        sig3.into_val(&f.env),
        &contexts,
    );
    assert_eq!(res3, Err(Ok(AegisError::RateLimitExceeded)));

    // Avanzar 61 segundos: la ventana por minuto se reinicia
    f.env.ledger().with_mut(|li| li.timestamp += 61);
    let (payload4, sig4) = sign_payload(&f.env, &f.agent_sk, Role::Agent, b"loop-4");
    let res4 = f.env.try_invoke_contract_check_auth::<AegisError>(
        &f.contract_id,
        &payload4,
        sig4.into_val(&f.env),
        &contexts,
    );
    assert!(res4.is_ok());
}

#[test]
fn test_daily_budget_exceeded_and_resets_after_24h() {
    let f = setup();
    let contexts = vec![
        &f.env,
        transfer_ctx(&f.env, &f.token_id, &f.contract_id, &f.approved_merchant, 5_000_000),
    ];

    // 2 pagos de 0.50 USDC = 1.00 USDC gastado (límite diario = 1.20 USDC)
    for seed in [b"day-1".as_slice(), b"day-2".as_slice()] {
        let (payload, sig) = sign_payload(&f.env, &f.agent_sk, Role::Agent, seed);
        assert!(f
            .env
            .try_invoke_contract_check_auth::<AegisError>(
                &f.contract_id,
                &payload,
                sig.into_val(&f.env),
                &contexts,
            )
            .is_ok());
    }

    // Avanzar 2 minutos para no chocar con rate limit, pero seguir en el mismo día
    f.env.ledger().with_mut(|li| li.timestamp += 120);

    // 3er pago de 0.50 USDC llevaría el total a 1.50 USDC > 1.20 USDC
    let (payload3, sig3) = sign_payload(&f.env, &f.agent_sk, Role::Agent, b"day-3");
    let res3 = f.env.try_invoke_contract_check_auth::<AegisError>(
        &f.contract_id,
        &payload3,
        sig3.into_val(&f.env),
        &contexts,
    );
    assert_eq!(res3, Err(Ok(AegisError::ExceedsDailyLimit)));

    // Avanzar 24 horas: presupuesto diario reiniciado
    f.env.ledger().with_mut(|li| li.timestamp += 86_400);
    let (payload4, sig4) = sign_payload(&f.env, &f.agent_sk, Role::Agent, b"day-4");
    let res4 = f.env.try_invoke_contract_check_auth::<AegisError>(
        &f.contract_id,
        &payload4,
        sig4.into_val(&f.env),
        &contexts,
    );
    assert!(res4.is_ok());
}

#[test]
fn test_kill_switch_blocks_agent_but_owner_still_authorized() {
    let f = setup();
    f.client.set_paused(&true);

    let contexts = vec![
        &f.env,
        transfer_ctx(&f.env, &f.token_id, &f.contract_id, &f.approved_merchant, 1_000_000),
    ];

    // Agente bloqueado inmediatamente
    let (p_agent, s_agent) = sign_payload(&f.env, &f.agent_sk, Role::Agent, b"paused-agent");
    let res_agent = f.env.try_invoke_contract_check_auth::<AegisError>(
        &f.contract_id,
        &p_agent,
        s_agent.into_val(&f.env),
        &contexts,
    );
    assert_eq!(res_agent, Err(Ok(AegisError::VaultPaused)));

    // Owner mantiene control total incluso con el agente congelado
    let (p_owner, s_owner) = sign_payload(&f.env, &f.owner_sk, Role::Owner, b"paused-owner");
    let res_owner = f.env.try_invoke_contract_check_auth::<AegisError>(
        &f.contract_id,
        &p_owner,
        s_owner.into_val(&f.env),
        &contexts,
    );
    assert!(res_owner.is_ok());
}

#[test]
fn test_agent_cannot_modify_own_policy() {
    let f = setup();
    let (payload, sig) = sign_payload(&f.env, &f.agent_sk, Role::Agent, b"self-mod");
    let self_ctx = vec![
        &f.env,
        Context::Contract(ContractContext {
            contract: f.contract_id.clone(),
            fn_name: symbol_short!("set_pause"),
            args: vec![&f.env, false.into_val(&f.env)],
        }),
    ];

    let res = f.env.try_invoke_contract_check_auth::<AegisError>(
        &f.contract_id,
        &payload,
        sig.into_val(&f.env),
        &self_ctx,
    );
    assert_eq!(res, Err(Ok(AegisError::ActionNotAllowed)));
}

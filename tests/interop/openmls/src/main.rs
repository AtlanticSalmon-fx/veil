// OpenMLS side of the ts-mls <-> OpenMLS interop test (tests/interop.ts).
//
// Holds any number of OpenMLS clients and acts on them one command at a time:
// one JSON object per line on stdin, one JSON answer per line on stdout. All
// MLS data crosses as base64 of its TLS encoding, exactly the bytes Veil puts
// on the wire, so the TypeScript side can hand them to ts-mls unchanged.
//
// The group settings mirror Veil's client (src/client/device.ts):
// X25519/AES-128-GCM/Ed25519, BasicCredential with Veil's identity bytes,
// ratchet tree in the Welcome, commits and messages as PrivateMessage,
// one past epoch kept for late application messages, 5000 forward steps.
use std::collections::HashMap;
use std::io::{BufRead, Write};

use base64::{engine::general_purpose::STANDARD as B64, Engine};
use openmls::prelude::{tls_codec::*, *};
use openmls_basic_credential::SignatureKeyPair;
use openmls_rust_crypto::OpenMlsRustCrypto;
use serde_json::{json, Value};

const CS: Ciphersuite = Ciphersuite::MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519;

struct Client {
    provider: OpenMlsRustCrypto,
    signer: SignatureKeyPair,
    group: Option<MlsGroup>,
}

type R<T> = Result<T, String>;

fn e<E: std::fmt::Debug>(what: &'static str) -> impl FnOnce(E) -> String {
    move |x| format!("{what}: {x:?}")
}

fn b64(v: &[u8]) -> String {
    B64.encode(v)
}

fn unb64(v: &Value, k: &str) -> R<Vec<u8>> {
    let s = v.get(k).and_then(Value::as_str).ok_or(format!("missing {k}"))?;
    B64.decode(s).map_err(e("base64"))
}

fn str_of<'a>(v: &'a Value, k: &str) -> R<&'a str> {
    v.get(k).and_then(Value::as_str).ok_or(format!("missing {k}"))
}

fn create_config() -> MlsGroupCreateConfig {
    MlsGroupCreateConfig::builder()
        .ciphersuite(CS)
        .use_ratchet_tree_extension(true)
        .wire_format_policy(PURE_CIPHERTEXT_WIRE_FORMAT_POLICY)
        .max_past_epochs(1)
        .sender_ratchet_configuration(SenderRatchetConfiguration::new(5, 5000))
        .build()
}

fn join_config() -> MlsGroupJoinConfig {
    MlsGroupJoinConfig::builder()
        .use_ratchet_tree_extension(true)
        .wire_format_policy(PURE_CIPHERTEXT_WIRE_FORMAT_POLICY)
        .max_past_epochs(1)
        .sender_ratchet_configuration(SenderRatchetConfiguration::new(5, 5000))
        .build()
}

fn cred(identity: Vec<u8>, signer: &SignatureKeyPair) -> CredentialWithKey {
    CredentialWithKey {
        credential: BasicCredential::new(identity).into(),
        signature_key: signer.public().into(),
    }
}

/// Everything the test compares between members after each step.
fn snapshot(g: &MlsGroup, provider: &OpenMlsRustCrypto) -> R<Value> {
    let members: Vec<Value> = g
        .members()
        .map(|m| {
            json!({
                "index": m.index.u32(),
                "identity": b64(m.credential.serialized_content()),
                "sigKey": b64(&m.signature_key),
            })
        })
        .collect();
    let gc = g.public_group().group_context();
    let token = g
        .export_secret(provider.crypto(), "veil send token", &[], 32)
        .map_err(e("export_secret"))?;
    Ok(json!({
        "epoch": g.epoch().as_u64(),
        "treeHash": b64(gc.tree_hash()),
        "transcriptHash": b64(gc.confirmed_transcript_hash()),
        "epochAuthenticator": b64(g.epoch_authenticator().as_slice()),
        "exporter": b64(&token),
        "ownIndex": g.own_leaf_index().u32(),
        "members": members,
    }))
}

fn client<'a>(clients: &'a mut HashMap<String, Client>, v: &Value) -> R<&'a mut Client> {
    let who = str_of(v, "who")?;
    clients.get_mut(who).ok_or(format!("no client {who}"))
}

fn group(c: &mut Client) -> R<&mut MlsGroup> {
    c.group.as_mut().ok_or("not in a group".into())
}

fn key_package_in(bytes: &[u8], provider: &OpenMlsRustCrypto) -> R<KeyPackage> {
    let kp = KeyPackageIn::tls_deserialize_exact(bytes).map_err(e("decode key package"))?;
    let dbg = format!("{kp:?}");
    kp.validate(provider.crypto(), ProtocolVersion::Mls10).map_err(|x| format!("validate key package: {x:?} [{dbg}]"))
}

fn run(clients: &mut HashMap<String, Client>, v: &Value) -> R<Value> {
    match str_of(v, "op")? {
        "validateKp" => {
            let bytes = unb64(v, "kp")?;
            key_package_in(&bytes, &OpenMlsRustCrypto::default())?;
            Ok(json!({}))
        }
        "version" => Ok(json!({ "openmls": "0.9.2" })),
        // A new client: its own provider (key store) and Ed25519 signature key.
        "newClient" => {
            let who = str_of(v, "who")?.to_string();
            let provider = OpenMlsRustCrypto::default();
            let signer = SignatureKeyPair::new(CS.signature_algorithm()).map_err(e("signature key"))?;
            signer.store(provider.storage()).map_err(e("store signature key"))?;
            let sig_key = b64(signer.public());
            clients.insert(who, Client { provider, signer, group: None });
            Ok(json!({ "sigKey": sig_key }))
        }
        // A key package (raw KeyPackage, as Veil's server stores them).
        "keyPackage" => {
            let identity = unb64(v, "identity")?;
            let c = client(clients, v)?;
            let bundle = KeyPackage::builder()
                .build(CS, &c.provider, &c.signer, cred(identity, &c.signer))
                .map_err(e("build key package"))?;
            Ok(json!({ "kp": b64(&bundle.key_package().tls_serialize_detached().map_err(e("encode"))?) }))
        }
        "create" => {
            let identity = unb64(v, "identity")?;
            let group_id = unb64(v, "groupId")?;
            let c = client(clients, v)?;
            let g = MlsGroup::new_with_group_id(
                &c.provider,
                &c.signer,
                &create_config(),
                GroupId::from_slice(&group_id),
                cred(identity, &c.signer),
            )
            .map_err(e("create group"))?;
            c.group = Some(g);
            Ok(json!({}))
        }
        "join" => {
            let welcome = unb64(v, "welcome")?;
            let c = client(clients, v)?;
            let msg = MlsMessageIn::tls_deserialize_exact(&welcome).map_err(e("decode welcome"))?;
            let MlsMessageBodyIn::Welcome(w) = msg.extract() else {
                return Err("not a welcome".into());
            };
            let staged = StagedWelcome::new_from_welcome(&c.provider, &join_config(), w, None).map_err(e("stage welcome"))?;
            let g = staged.into_group(&c.provider).map_err(e("join"))?;
            c.group = Some(g);
            Ok(json!({}))
        }
        // One commit with any mix of adds, removes and a forced path update.
        // Merged right away: the test only delivers it to the others after.
        "commit" => {
            let adds = v.get("add").and_then(Value::as_array).cloned().unwrap_or_default();
            let removes: Vec<LeafNodeIndex> = v
                .get("remove")
                .and_then(Value::as_array)
                .map(|a| a.iter().filter_map(Value::as_u64).map(|n| LeafNodeIndex::new(n as u32)).collect())
                .unwrap_or_default();
            let update = v.get("update").and_then(Value::as_bool).unwrap_or(false);
            let c = client(clients, v)?;
            let mut kps = vec![];
            for a in &adds {
                let bytes = B64.decode(a.as_str().unwrap_or_default()).map_err(e("base64"))?;
                kps.push(key_package_in(&bytes, &c.provider)?);
            }
            let Client { provider, signer, group } = c;
            let g = group.as_mut().ok_or("not in a group")?;
            let bundle = g
                .commit_builder()
                .propose_adds(kps)
                .propose_removals(removes)
                .force_self_update(update)
                .load_psks(provider.storage())
                .map_err(e("load psks"))?
                .build(provider.rand(), provider.crypto(), signer, |_| true)
                .map_err(e("build commit"))?
                .stage_commit(provider)
                .map_err(e("stage commit"))?;
            let (commit, welcome, _) = bundle.into_messages();
            g.merge_pending_commit(provider).map_err(e("merge own commit"))?;
            let welcome = match welcome {
                Some(w) => Some(b64(&w.tls_serialize_detached().map_err(e("encode"))?)),
                None => None,
            };
            Ok(json!({ "commit": b64(&commit.tls_serialize_detached().map_err(e("encode"))?), "welcome": welcome }))
        }
        "send" => {
            let data = unb64(v, "data")?;
            let c = client(clients, v)?;
            let Client { provider, signer, group } = c;
            let g = group.as_mut().ok_or("not in a group")?;
            let m = g.create_message(provider, signer, &data).map_err(e("create message"))?;
            Ok(json!({ "msg": b64(&m.tls_serialize_detached().map_err(e("encode"))?) }))
        }
        "process" => {
            let bytes = unb64(v, "msg")?;
            let c = client(clients, v)?;
            let Client { provider, group, .. } = c;
            let g = group.as_mut().ok_or("not in a group")?;
            let msg = MlsMessageIn::tls_deserialize_exact(&bytes).map_err(e("decode message"))?;
            let pm = msg.try_into_protocol_message().map_err(e("not a protocol message"))?;
            let processed = g.process_message(provider, pm).map_err(e("process message"))?;
            let sender = match processed.sender() {
                Sender::Member(i) => Some(i.u32()),
                _ => None,
            };
            let epoch = processed.epoch().as_u64();
            match processed.into_content() {
                ProcessedMessageContent::ApplicationMessage(a) => {
                    Ok(json!({ "kind": "app", "data": b64(&a.into_bytes()), "sender": sender, "epoch": epoch }))
                }
                ProcessedMessageContent::StagedCommitMessage(sc) => {
                    let removed_me = sc.self_removed();
                    let adds = sc.add_proposals().count();
                    let removes: Vec<u32> = sc.remove_proposals().map(|p| p.remove_proposal().removed().u32()).collect();
                    g.merge_staged_commit(provider, *sc).map_err(e("merge commit"))?;
                    Ok(json!({ "kind": "commit", "sender": sender, "epoch": epoch, "adds": adds, "removes": removes, "removedMe": removed_me }))
                }
                ProcessedMessageContent::ProposalMessage(p) => {
                    g.store_pending_proposal(provider.storage(), *p).map_err(e("store proposal"))?;
                    Ok(json!({ "kind": "proposal", "sender": sender, "epoch": epoch }))
                }
                other => Err(format!("unexpected message content: {other:?}")),
            }
        }
        "state" => {
            let c = client(clients, v)?;
            let provider = &c.provider;
            let g = c.group.as_ref().ok_or("not in a group")?;
            if !g.is_active() {
                return Ok(json!({ "active": false }));
            }
            let mut s = snapshot(g, provider)?;
            s["active"] = json!(true);
            Ok(s)
        }
        "drop" => {
            let c = client(clients, v)?;
            group(c)?;
            c.group = None;
            Ok(json!({}))
        }
        op => Err(format!("unknown op {op}")),
    }
}

fn main() {
    let mut clients = HashMap::new();
    let stdin = std::io::stdin();
    let mut out = std::io::stdout().lock();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let answer = match serde_json::from_str::<Value>(&line) {
            Ok(v) => match run(&mut clients, &v) {
                Ok(mut r) => {
                    r["ok"] = json!(true);
                    r
                }
                Err(err) => json!({ "ok": false, "error": err }),
            },
            Err(err) => json!({ "ok": false, "error": format!("bad json: {err}") }),
        };
        writeln!(out, "{answer}").unwrap();
        out.flush().unwrap();
    }
}

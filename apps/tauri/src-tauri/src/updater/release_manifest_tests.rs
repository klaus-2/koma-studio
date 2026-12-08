use std::fs;

use base64::{Engine, engine::general_purpose::STANDARD as BASE64};
use ed25519_dalek::Signer;
use sha2::{Digest, Sha256};

use super::*;

const BLAKE2B_IV: [u64; 8] = [
    0x6a09_e667_f3bc_c908,
    0xbb67_ae85_84ca_a73b,
    0x3c6e_f372_fe94_f82b,
    0xa54f_f53a_5f1d_36f1,
    0x510e_527f_ade6_82d1,
    0x9b05_688c_2b3e_6c1f,
    0x1f83_d9ab_fb41_bd6b,
    0x5be0_cd19_137e_2179,
];

const BLAKE2B_SIGMA: [[usize; 16]; 12] = [
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
    [14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3],
    [11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4],
    [7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8],
    [9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13],
    [2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9],
    [12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11],
    [13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10],
    [6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5],
    [10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0],
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
    [14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3],
];

fn rotr64(value: u64, bits: u32) -> u64 {
    value.rotate_right(bits)
}

fn blake2b_512(input: &[u8]) -> [u8; 64] {
    let mut state = BLAKE2B_IV;
    state[0] ^= 0x0101_0040;
    let mut offset = 0_u64;
    let mut index = 0_usize;
    while index + 128 < input.len() {
        blake2b_compress(&mut state, &input[index..index + 128], offset + 128, false);
        index += 128;
        offset += 128;
    }
    let mut block = [0_u8; 128];
    let tail = &input[index..];
    block[..tail.len()].copy_from_slice(tail);
    blake2b_compress(&mut state, &block, offset + tail.len() as u64, true);
    let mut out = [0_u8; 64];
    for (slot, word) in out.chunks_exact_mut(8).zip(state) {
        slot.copy_from_slice(&word.to_le_bytes());
    }
    out
}

fn blake2b_compress(state: &mut [u64; 8], block: &[u8], count: u64, last: bool) {
    let mut message = [0_u64; 16];
    for (slot, chunk) in message.iter_mut().zip(block.chunks_exact(8)) {
        let mut bytes = [0_u8; 8];
        bytes.copy_from_slice(chunk);
        *slot = u64::from_le_bytes(bytes);
    }
    let mut vector = [0_u64; 16];
    vector[..8].copy_from_slice(state);
    vector[8..].copy_from_slice(&BLAKE2B_IV);
    vector[12] ^= count;
    if last {
        vector[14] = !vector[14];
    }
    for round in 0..12 {
        blake2b_round(&mut vector, &message, round);
    }
    for index in 0..8 {
        state[index] ^= vector[index] ^ vector[index + 8];
    }
}

fn blake2b_round(vector: &mut [u64; 16], message: &[u64; 16], round: usize) {
    let mix = |vector: &mut [u64; 16], a: usize, b: usize, c: usize, d: usize, x: u64, y: u64| {
        vector[a] = vector[a].wrapping_add(vector[b]).wrapping_add(x);
        vector[d] = rotr64(vector[d] ^ vector[a], 32);
        vector[c] = vector[c].wrapping_add(vector[d]);
        vector[b] = rotr64(vector[b] ^ vector[c], 24);
        vector[a] = vector[a].wrapping_add(vector[b]).wrapping_add(y);
        vector[d] = rotr64(vector[d] ^ vector[a], 16);
        vector[c] = vector[c].wrapping_add(vector[d]);
        vector[b] = rotr64(vector[b] ^ vector[c], 63);
    };
    let sigma = &BLAKE2B_SIGMA[round];
    mix(vector, 0, 4, 8, 12, message[sigma[0]], message[sigma[1]]);
    mix(vector, 1, 5, 9, 13, message[sigma[2]], message[sigma[3]]);
    mix(vector, 2, 6, 10, 14, message[sigma[4]], message[sigma[5]]);
    mix(vector, 3, 7, 11, 15, message[sigma[6]], message[sigma[7]]);
    mix(vector, 0, 5, 10, 15, message[sigma[8]], message[sigma[9]]);
    mix(vector, 1, 6, 11, 12, message[sigma[10]], message[sigma[11]]);
    mix(vector, 2, 7, 8, 13, message[sigma[12]], message[sigma[13]]);
    mix(vector, 3, 4, 9, 14, message[sigma[14]], message[sigma[15]]);
}

struct EphemeralMinisign {
    signing_key: ed25519_dalek::SigningKey,
    key_id: [u8; 8],
    pubkey_text: String,
    pubkey_base64: String,
}

fn ephemeral_bytes<const N: usize>(counter: &mut u64) -> [u8; N] {
    let mut out = [0_u8; N];
    let mut filled = 0;
    while filled < N {
        *counter = counter.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mixed = counter
            .wrapping_mul(0xbf58_476d_1ce4_e5b9)
            .rotate_left(17)
            ^ 0x94d0_49bb_1331_11eb;
        let bytes = mixed.to_le_bytes();
        let take = (N - filled).min(bytes.len());
        out[filled..filled + take].copy_from_slice(&bytes[..take]);
        filled += take;
    }
    out
}

impl EphemeralMinisign {
    fn generate(counter: &mut u64) -> Self {
        let seed = ephemeral_bytes::<32>(counter);
        let key_id = ephemeral_bytes::<8>(counter);
        let signing_key = ed25519_dalek::SigningKey::from_bytes(&seed);
        let verifying = signing_key.verifying_key().to_bytes();
        let mut raw_key = Vec::with_capacity(42);
        raw_key.extend_from_slice(b"Ed");
        raw_key.extend_from_slice(&key_id);
        raw_key.extend_from_slice(&verifying);
        let key_line = BASE64.encode(&raw_key);
        let pubkey_text = format!("untrusted comment: ephemeral minisign public key\n{key_line}\n");
        let pubkey_base64 = BASE64.encode(pubkey_text.as_bytes());
        Self {
            signing_key,
            key_id,
            pubkey_text,
            pubkey_base64,
        }
    }

    fn sign(&self, payload: &[u8], trusted_comment: &str, prehashed: bool) -> String {
        let message = if prehashed {
            blake2b_512(payload).to_vec()
        } else {
            payload.to_vec()
        };
        let data_sig = self.signing_key.sign(&message).to_bytes();
        let mut global_message = Vec::with_capacity(64 + trusted_comment.len());
        global_message.extend_from_slice(&data_sig);
        global_message.extend_from_slice(trusted_comment.as_bytes());
        let global_sig = self.signing_key.sign(&global_message).to_bytes();
        let algorithm = if prehashed { b"ED" } else { b"Ed" };
        let mut line2 = Vec::with_capacity(74);
        line2.extend_from_slice(algorithm);
        line2.extend_from_slice(&self.key_id);
        line2.extend_from_slice(&data_sig);
        format!(
            "untrusted comment: ephemeral signature\n{}\ntrusted comment: {}\n{}\n",
            BASE64.encode(line2),
            trusted_comment,
            BASE64.encode(global_sig)
        )
    }
}

fn sign_version(key: &EphemeralMinisign, payload: &[u8], version: &str, prehashed: bool) -> String {
    key.sign(
        payload,
        &format!("timestamp:1\tfile:payload.bin\tversion:{version}"),
        prehashed,
    )
}

pub(crate) fn sign_bytes_for_test(payload: &[u8], version: &str) -> (String, String) {
    let mut counter = 0x6b6f_6d61_0003 ^ payload.len() as u64;
    let key = EphemeralMinisign::generate(&mut counter);
    let signature = sign_version(&key, payload, version, true);
    (key.pubkey_text, signature)
}

#[test]
fn blake2b_512_matches_known_vectors() {
    assert_eq!(
        hex::encode(blake2b_512(b"")),
        "786a02f742015903c6c6fd852552d272912f4740e15847618a86e217f71f5419\
         d25e1031afee585313896444934eb04b903a685b1448b755d56f701afe9be2ce"
    );
    assert_eq!(
        hex::encode(blake2b_512(b"abc")),
        "ba80a53f981c4d0d6a2797b69f12f6e94c212f14685ac4b74b12bb6fdbffa2d1\
         7d87c5392aab792dc252d5de4533cc9518d38aa8dbf1925ab92386edd4009923"
    );
}

#[test]
fn verifies_prehashed_and_legacy_signatures_and_rejects_tampering() {
    let mut counter = 0x6b6f_6d61_0001;
    let key = EphemeralMinisign::generate(&mut counter);
    let payload = b"koma release manifest";
    for prehashed in [true, false] {
        let signature = sign_version(&key, payload, "1.6.0", prehashed);
        let comment = verify_minisign_bytes(&key.pubkey_text, payload, &signature)
            .unwrap_or_else(|error| panic!("{error}"));
        assert!(comment.contains("version:1.6.0"));
        let wrapped = BASE64.encode(signature.as_bytes());
        assert!(verify_minisign_bytes(&key.pubkey_base64, payload, &wrapped).is_ok());

        let mut tampered = payload.to_vec();
        tampered[0] ^= 0x01;
        assert!(verify_minisign_bytes(&key.pubkey_text, &tampered, &signature).is_err());
    }

    let other = EphemeralMinisign::generate(&mut counter);
    let foreign = sign_version(&key, payload, "1.6.0", true);
    assert!(verify_minisign_bytes(&other.pubkey_text, payload, &foreign).is_err());

    let mut comment_lines: Vec<String> = foreign.lines().map(str::to_string).collect();
    comment_lines[2] = "trusted comment: timestamp:1\tfile:payload.bin\tversion:9.9.9".to_string();
    let rewritten = format!("{}\n", comment_lines.join("\n"));
    assert!(verify_minisign_bytes(&key.pubkey_text, payload, &rewritten).is_err());

    assert!(verify_minisign_bytes("not a key", payload, &foreign).is_err());
    assert!(verify_minisign_bytes(&key.pubkey_text, payload, "not-a-signature").is_err());
    assert!(verify_minisign_bytes(&BASE64.encode(b"short"), payload, &foreign).is_err());
}

#[test]
fn streaming_file_verification_returns_comment_and_sha256() {
    let mut counter = 0x6b6f_6d61_0002;
    let key = EphemeralMinisign::generate(&mut counter);
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("bundle.bin");
    let payload: Vec<u8> = (0..(70 * 1024 + 13)).map(|i| (i % 251) as u8).collect();
    fs::write(&path, &payload).unwrap();
    let signature = sign_version(&key, &payload, "1.6.0", true);
    let (comment, digest) =
        verify_minisign_file_and_sha256(&key.pubkey_text, &path, &signature).unwrap();
    assert!(comment.contains("version:1.6.0"));
    assert_eq!(digest, hex::encode(Sha256::digest(&payload)));

    let legacy = sign_version(&key, &payload, "1.6.0", false);
    let (legacy_comment, legacy_digest) =
        verify_minisign_file_and_sha256(&key.pubkey_base64, &path, &legacy).unwrap();
    assert_eq!(legacy_digest, digest);
    assert!(legacy_comment.contains("version:1.6.0"));

    fs::write(&path, b"tampered").unwrap();
    assert!(verify_minisign_file_and_sha256(&key.pubkey_text, &path, &signature).is_err());
    assert!(verify_minisign_file_and_sha256(
        &key.pubkey_text,
        &dir.path().join("missing.bin"),
        &signature
    )
    .is_err());
    let other = EphemeralMinisign::generate(&mut counter);
    fs::write(&path, &payload).unwrap();
    assert!(verify_minisign_file_and_sha256(&other.pubkey_text, &path, &signature).is_err());
}

#[test]
fn trusted_version_matches_leniently_and_blocks_downgrade() {
    let comment = "timestamp:1\tfile:ui.tar.zst\tversion:v1.6.0";
    assert!(verify_minisign_trusted_version(comment, "1.6.0", true).is_ok());
    assert!(verify_minisign_trusted_version(comment, "1.6.0-beta.1", true).is_err());
    assert!(verify_minisign_trusted_version("timestamp:1\tversion:1.5.9", "1.6.0", true).is_err());
    let beta = "version:1.6.0-beta.1\ttimestamp:1";
    assert!(verify_minisign_trusted_version(beta, "v1.6.0-beta.1", true).is_ok());
    assert!(verify_minisign_trusted_version(beta, "1.6.0-beta.2", true).is_err());
    assert!(verify_minisign_trusted_version("timestamp:1\tfile:only", "1.6.0", true).is_err());
    assert!(verify_minisign_trusted_version("timestamp:1\tfile:only", "1.6.0", false).is_ok());
}

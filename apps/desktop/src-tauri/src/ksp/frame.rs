// KSP frames are M2 section 4 frames, byte for byte (M4 section 4.1). This is
// the subset of the Rust M2 codec (`services/kairos-pty/rust/src/frame.rs`)
// the relay needs, copied rather than shared so the desktop crate keeps its own
// Cargo workspace and lockfile (KAI-073 inventory section 1.2). Keep the two in
// step: the constants, header rules, and binary rules here are the same bytes.
use serde_json::{Map, Value};

pub const FRAME_HEADER: usize = 8;
pub const BIN_HEADER: usize = 36;
pub const FRAME_CONTROL: u8 = 0x01;
pub const FRAME_BINARY: u8 = 0x02;

pub const BIN_OUTPUT: u8 = 0x01;
pub const BIN_INPUT: u8 = 0x02;
pub const BIN_SNAPSHOT_CHUNK: u8 = 0x03;

// M2 section 4.4 and M4 sections 4.3 and 8.1.
pub const MAX_CONTROL_BODY: usize = 262_144;
pub const MAX_BINARY_BODY: usize = 262_180;
pub const MAX_OUTPUT_CHUNK: usize = 65_536;
pub const MAX_SNAPSHOT_CHUNK: usize = 262_144;
pub const MAX_INPUT_PAYLOAD: usize = 65_536;

const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FrameError(pub String);

pub struct RawFrame {
    pub frame_type: u8,
    pub body: Vec<u8>,
}

pub struct BinaryFrame {
    pub bin_type: u8,
    pub flags: u8,
    pub session_id: String,
    pub runtime_epoch: u32,
    pub position: u64,
    pub lease_gen: u32,
    pub payload_len: usize,
}

pub fn is_uuid(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 36
        && bytes.iter().enumerate().all(|(i, &b)| match i {
            8 | 13 | 18 | 23 => b == b'-',
            _ => b.is_ascii_digit() || (b'a'..=b'f').contains(&b),
        })
}

fn bytes_to_uuid(src: &[u8]) -> String {
    let mut s = String::with_capacity(36);
    for (i, b) in src.iter().take(16).enumerate() {
        if i == 4 || i == 6 || i == 8 || i == 10 {
            s.push('-');
        }
        s.push_str(&format!("{b:02x}"));
    }
    s
}

pub fn encode_control(message: &Value) -> Vec<u8> {
    let body = serde_json::to_vec(message).unwrap_or_default();
    let mut out = Vec::with_capacity(FRAME_HEADER + body.len());
    out.extend_from_slice(&(body.len() as u32).to_be_bytes());
    out.extend_from_slice(&[FRAME_CONTROL, 0, 0, 0]);
    out.extend_from_slice(&body);
    out
}

/// Encodes one binary frame. Tests use it; the relay never builds binary frames.
#[cfg(test)]
pub fn encode_binary(bin_type: u8, flags: u8, session_id: &str, epoch: u32, position: u64, lease_gen: u32, payload: &[u8]) -> Vec<u8> {
    let mut out = vec![0u8; FRAME_HEADER + BIN_HEADER];
    out[0..4].copy_from_slice(&((BIN_HEADER + payload.len()) as u32).to_be_bytes());
    out[4] = FRAME_BINARY;
    let b = FRAME_HEADER;
    out[b] = bin_type;
    out[b + 1] = flags;
    let hex: Vec<u8> = session_id.bytes().filter(|&c| c != b'-').collect();
    let nibble = |c: u8| if c.is_ascii_digit() { c - b'0' } else { c - b'a' + 10 };
    for i in 0..16 {
        out[b + 4 + i] = (nibble(hex[2 * i]) << 4) | nibble(hex[2 * i + 1]);
    }
    out[b + 20..b + 24].copy_from_slice(&epoch.to_be_bytes());
    out[b + 24..b + 32].copy_from_slice(&position.to_be_bytes());
    out[b + 32..b + 36].copy_from_slice(&lease_gen.to_be_bytes());
    out.extend_from_slice(payload);
    out
}

pub fn parse_binary(body: &[u8]) -> Result<BinaryFrame, FrameError> {
    if body.len() < BIN_HEADER {
        return Err(FrameError(format!("binary body is {} bytes, shorter than its 36-byte header", body.len())));
    }
    if body[2] != 0 || body[3] != 0 {
        return Err(FrameError("binary reserved bytes are nonzero".into()));
    }
    let position = u64::from_be_bytes(body[24..32].try_into().unwrap_or([0; 8]));
    if position > MAX_SAFE_INTEGER {
        return Err(FrameError("binary position exceeds 2^53 - 1".into()));
    }
    Ok(BinaryFrame {
        bin_type: body[0],
        flags: body[1],
        session_id: bytes_to_uuid(&body[4..20]),
        runtime_epoch: u32::from_be_bytes(body[20..24].try_into().unwrap_or([0; 4])),
        position,
        lease_gen: u32::from_be_bytes(body[32..36].try_into().unwrap_or([0; 4])),
        payload_len: body.len() - BIN_HEADER,
    })
}

/// M4 section 4.4's binary rows for a frame a client sends: only `input`, no
/// flags (the replay bit is always 0 on KSP), and the input payload bound.
pub fn check_client_binary(frame: &BinaryFrame) -> Result<(), FrameError> {
    if frame.bin_type != BIN_INPUT {
        return Err(FrameError(format!("bin_type 0x{:x} is not input", frame.bin_type)));
    }
    if frame.flags != 0 {
        return Err(FrameError(format!("bin_flags 0x{:x} not allowed on input", frame.flags)));
    }
    if frame.payload_len > MAX_INPUT_PAYLOAD {
        return Err(FrameError(format!("input payload is {} bytes, over max_input_payload {MAX_INPUT_PAYLOAD}", frame.payload_len)));
    }
    Ok(())
}

/// Checks one 8-byte header and returns `(frame_type, body_length)`. Any
/// violation is fatal: framing cannot resynchronize.
fn check_header(p: &[u8]) -> Result<(u8, usize), FrameError> {
    let length = u32::from_be_bytes([p[0], p[1], p[2], p[3]]) as usize;
    let frame_type = p[4];
    if frame_type != FRAME_CONTROL && frame_type != FRAME_BINARY {
        return Err(FrameError(format!("frame_type 0x{frame_type:x} is unknown")));
    }
    if p[5] != 0 {
        return Err(FrameError("frame flags are nonzero".into()));
    }
    if p[6] != 0 || p[7] != 0 {
        return Err(FrameError("frame reserved bytes are nonzero".into()));
    }
    let limit = if frame_type == FRAME_CONTROL { MAX_CONTROL_BODY } else { MAX_BINARY_BODY };
    if length > limit {
        return Err(FrameError(format!("body_length {length} exceeds {limit}")));
    }
    Ok((frame_type, length))
}

/// Splits bytes that must hold only whole frames (one `ksp_send` call).
pub fn split_whole(bytes: &[u8]) -> Result<Vec<RawFrame>, FrameError> {
    let mut frames = Vec::new();
    let mut offset = 0;
    while offset < bytes.len() {
        let rest = &bytes[offset..];
        if rest.len() < FRAME_HEADER {
            return Err(FrameError("trailing bytes shorter than a frame header".into()));
        }
        let (frame_type, length) = check_header(rest)?;
        if rest.len() - FRAME_HEADER < length {
            return Err(FrameError("a frame is cut short".into()));
        }
        frames.push(RawFrame { frame_type, body: rest[FRAME_HEADER..FRAME_HEADER + length].to_vec() });
        offset += FRAME_HEADER + length;
    }
    Ok(frames)
}

/// Incremental reader for the daemon's stream. It checks headers only and
/// hands back whole frames as the exact bytes received (relay rule 4).
#[derive(Default)]
pub struct FrameSplitter {
    pending: Vec<u8>,
}

impl FrameSplitter {
    /// Returns the whole frames now complete, as one contiguous byte run, plus
    /// each frame's `(frame_type, body range)` inside it.
    #[expect(clippy::type_complexity, reason = "one caller; the doc comment names the parts")]
    pub fn push(&mut self, chunk: &[u8]) -> Result<(Vec<u8>, Vec<(u8, std::ops::Range<usize>)>), FrameError> {
        self.pending.extend_from_slice(chunk);
        let mut offset = 0;
        let mut frames = Vec::new();
        while self.pending.len() - offset >= FRAME_HEADER {
            let (frame_type, length) = check_header(&self.pending[offset..])?;
            if self.pending.len() - offset - FRAME_HEADER < length {
                break;
            }
            let start = offset + FRAME_HEADER;
            frames.push((frame_type, start..start + length));
            offset = start + length;
        }
        let whole: Vec<u8> = self.pending.drain(..offset).collect();
        Ok((whole, frames))
    }

    /// Bytes of a frame not yet complete.
    pub fn into_pending(self) -> Vec<u8> {
        self.pending
    }
}

/// Decodes a control body as strict UTF-8 JSON. None when it is not one JSON
/// object, or when it escapes a lone UTF-16 surrogate. The M2 codec maps a lone
/// surrogate to `\u0000` so the daemon can answer E_INVALID_ARGUMENT; the relay
/// refuses it instead, so the string it checks is the string the daemon reads.
pub fn parse_control_body(body: &[u8]) -> Option<Map<String, Value>> {
    if has_lone_surrogate(body) {
        return None;
    }
    match serde_json::from_slice::<Value>(body) {
        Ok(Value::Object(map)) => Some(map),
        _ => None,
    }
}

fn surrogate_at(body: &[u8], i: usize) -> Option<u16> {
    if body.get(i) != Some(&b'\\') || body.get(i + 1) != Some(&b'u') {
        return None;
    }
    let hex = std::str::from_utf8(body.get(i + 2..i + 6)?).ok()?;
    let unit = u16::from_str_radix(hex, 16).ok()?;
    (0xd800..=0xdfff).contains(&unit).then_some(unit)
}

fn has_lone_surrogate(body: &[u8]) -> bool {
    let mut i = 0;
    while i < body.len() {
        if body[i] != b'\\' {
            i += 1;
            continue;
        }
        match surrogate_at(body, i) {
            Some(high) if high < 0xdc00 => match surrogate_at(body, i + 6) {
                Some(low) if low >= 0xdc00 => i += 12,
                _ => return true,
            },
            Some(_) => return true,
            None => i += 2,
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bad_header_is_fatal() {
        assert!(split_whole(&[0, 0, 0, 0, 1, 1, 0, 0]).is_err());
        assert!(split_whole(&[0, 0, 0, 0, 9, 0, 0, 0]).is_err());
        assert!(split_whole(&[0, 0x10, 0, 0, 1, 0, 0, 0]).is_err());
        assert!(FrameSplitter::default().push(&[0, 0, 0, 0, 1, 0, 1, 0]).is_err());
    }

    #[test]
    fn split_frames_reassemble_byte_for_byte() {
        let a = encode_control(&serde_json::json!({"a": 1}));
        let b = encode_binary(BIN_OUTPUT, 0, "0123abcd-0000-4000-8000-00000000beef", 7, 42, 0, b"hi");
        let all = [a.clone(), b.clone()].concat();
        let mut splitter = FrameSplitter::default();
        let (first, frames) = splitter.push(&all[..5]).unwrap();
        assert!(first.is_empty() && frames.is_empty());
        let (rest, frames) = splitter.push(&all[5..all.len() - 1]).unwrap();
        assert_eq!(rest, a);
        assert_eq!(frames.len(), 1);
        let (last, frames) = splitter.push(&all[all.len() - 1..]).unwrap();
        assert_eq!(last, b);
        assert_eq!(frames[0].0, FRAME_BINARY);
        let parsed = parse_binary(&last[frames[0].1.clone()]).unwrap();
        assert_eq!(parsed.session_id, "0123abcd-0000-4000-8000-00000000beef");
        assert_eq!((parsed.runtime_epoch, parsed.position, parsed.payload_len), (7, 42, 2));
    }

    #[test]
    fn whole_split_refuses_partial_frames() {
        let a = encode_control(&serde_json::json!({"a": 1}));
        assert_eq!(split_whole(&a).unwrap().len(), 1);
        assert!(split_whole(&a[..a.len() - 1]).is_err());
        assert!(split_whole(&[a, vec![0, 0]].concat()).is_err());
    }

    #[test]
    fn lone_surrogates_are_refused() {
        assert!(parse_control_body(br#"{"a":"x\ud800y"}"#).is_none());
        assert!(parse_control_body(br#"{"d":"\udc80"}"#).is_none());
        assert_eq!(parse_control_body(br#"{"b":"\ud83d\ude00","c":"\\ud800"}"#).unwrap()["b"], "\u{1F600}");
        assert!(parse_control_body(b"[1]").is_none());
        assert!(parse_control_body(b"\xff").is_none());
    }
}

// A port of packages/ksp/src/pty/schema.ts: validates JSON against the pty/v1
// schemas, which are compiled in from packages/ksp so both hosts read one source.
// It implements only the keywords those schemas use and refuses to load any
// other keyword or pattern, so an unsupported rule can never pass silently.
use serde_json::{Map, Value};
use std::collections::HashMap;

const FILES: [(&str, &str); 6] = [
    ("common.schema.json", include_str!("../../../../packages/ksp/schema/pty/v1/common.schema.json")),
    ("envelope.schema.json", include_str!("../../../../packages/ksp/schema/pty/v1/envelope.schema.json")),
    ("events.schema.json", include_str!("../../../../packages/ksp/schema/pty/v1/events.schema.json")),
    ("model.schema.json", include_str!("../../../../packages/ksp/schema/pty/v1/model.schema.json")),
    ("requests.schema.json", include_str!("../../../../packages/ksp/schema/pty/v1/requests.schema.json")),
    ("responses.schema.json", include_str!("../../../../packages/ksp/schema/pty/v1/responses.schema.json")),
];

const KEYWORDS: [&str; 25] = [
    "$schema",
    "$id",
    "$defs",
    "$ref",
    "$comment",
    "title",
    "description",
    "type",
    "properties",
    "required",
    "additionalProperties",
    "enum",
    "const",
    "minimum",
    "maximum",
    "minLength",
    "maxLength",
    "pattern",
    "items",
    "minItems",
    "maxItems",
    "allOf",
    "anyOf",
    "oneOf",
    "propertyNames",
];

const UUID_PATTERN: &str = "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";
const ERROR_CODE_PATTERN: &str = "^E_[A-Z_]+$";
const MAX_SAFE: f64 = 9_007_199_254_740_991.0;

pub struct Schemas {
    files: HashMap<&'static str, Value>,
}

impl Schemas {
    pub fn load() -> Result<Schemas, String> {
        let mut files = HashMap::new();
        for (name, text) in FILES {
            let schema: Value = serde_json::from_str(text).map_err(|e| format!("{name}: {e}"))?;
            audit(&schema, name)?;
            files.insert(name, schema);
        }
        Ok(Schemas { files })
    }

    fn resolve<'a>(&'a self, reference: &str, current: &'a str) -> Option<(&'a Value, &'a str)> {
        let (file_part, pointer) = reference.split_once('#').unwrap_or((reference, ""));
        let file: &str = if file_part.is_empty() { current } else { file_part };
        let (name, mut node) = self.files.get_key_value(file)?;
        for part in pointer.split('/').filter(|p| !p.is_empty()) {
            node = node.get(part.replace("~1", "/").replace("~0", "~"))?;
        }
        Some((node, name))
    }

    pub fn has(&self, reference: &str) -> bool {
        self.resolve(reference, "").is_some()
    }

    /// None when valid, else the first violation as "path: reason".
    pub fn validate(&self, reference: &str, value: &Value) -> Option<String> {
        match self.resolve(reference, "") {
            Some((node, file)) => self.check(node, value, "$", file),
            None => Some(format!("schema ref {reference} does not resolve")),
        }
    }

    fn check(&self, schema: &Value, value: &Value, path: &str, file: &str) -> Option<String> {
        let s = match schema {
            Value::Bool(false) => return Some(format!("{path}: not allowed")),
            Value::Object(map) => map,
            _ => return None,
        };
        if let Some(Value::String(reference)) = s.get("$ref") {
            match self.resolve(reference, file) {
                Some((node, target)) => {
                    if let Some(e) = self.check(node, value, path, target) {
                        return Some(e);
                    }
                }
                None => return Some(format!("schema ref {reference} does not resolve")),
            }
        }
        if let Some(t) = s.get("type") {
            let types: Vec<&str> = match t {
                Value::Array(list) => list.iter().filter_map(Value::as_str).collect(),
                Value::String(one) => vec![one.as_str()],
                _ => vec![],
            };
            if !types.iter().any(|ty| type_matches(ty, value)) {
                return Some(format!("{path}: expected {}", types.join(" or ")));
            }
        }
        if let Some(c) = s.get("const")
            && !deep_equal(c, value)
        {
            return Some(format!("{path}: expected {c}"));
        }
        if let Some(Value::Array(options)) = s.get("enum")
            && !options.iter().any(|o| deep_equal(o, value))
        {
            return Some(format!("{path}: not one of {}", Value::Array(options.clone())));
        }
        if let Some(n) = value.as_f64() {
            if let Some(min) = s.get("minimum").and_then(Value::as_f64)
                && n < min
            {
                return Some(format!("{path}: below {min}"));
            }
            if let Some(max) = s.get("maximum").and_then(Value::as_f64)
                && n > max
            {
                return Some(format!("{path}: above {max}"));
            }
        }
        if let Value::String(text) = value {
            let length = text.chars().count() as u64;
            if let Some(min) = s.get("minLength").and_then(Value::as_u64)
                && length < min
            {
                return Some(format!("{path}: shorter than {min}"));
            }
            if let Some(max) = s.get("maxLength").and_then(Value::as_u64)
                && length > max
            {
                return Some(format!("{path}: longer than {max}"));
            }
            if let Some(Value::String(pattern)) = s.get("pattern")
                && !pattern_matches(pattern, text)
            {
                return Some(format!("{path}: does not match {pattern}"));
            }
        }
        if let Value::Array(items) = value {
            if let Some(min) = s.get("minItems").and_then(Value::as_u64)
                && (items.len() as u64) < min
            {
                return Some(format!("{path}: fewer than {min} items"));
            }
            if let Some(max) = s.get("maxItems").and_then(Value::as_u64)
                && items.len() as u64 > max
            {
                return Some(format!("{path}: more than {max} items"));
            }
            if let Some(item_schema) = s.get("items") {
                for (i, item) in items.iter().enumerate() {
                    if let Some(e) = self.check(item_schema, item, &format!("{path}[{i}]"), file) {
                        return Some(e);
                    }
                }
            }
        }
        if let Value::Object(record) = value
            && let Some(e) = self.check_object(s, record, path, file)
        {
            return Some(e);
        }
        if let Some(Value::Array(subs)) = s.get("allOf") {
            for sub in subs {
                if let Some(e) = self.check(sub, value, path, file) {
                    return Some(e);
                }
            }
        }
        if let Some(Value::Array(subs)) = s.get("anyOf") {
            let errors: Vec<Option<String>> = subs.iter().map(|sub| self.check(sub, value, path, file)).collect();
            if !errors.iter().any(Option::is_none) {
                return Some(errors.into_iter().flatten().next().unwrap_or_else(|| format!("{path}: matches no alternative")));
            }
        }
        if let Some(Value::Array(subs)) = s.get("oneOf") {
            let matches = subs.iter().filter(|sub| self.check(sub, value, path, file).is_none()).count();
            if matches != 1 {
                return Some(format!("{path}: matches {matches} alternatives, expected exactly 1"));
            }
        }
        None
    }

    fn check_object(&self, s: &Map<String, Value>, record: &Map<String, Value>, path: &str, file: &str) -> Option<String> {
        if let Some(Value::Array(required)) = s.get("required") {
            for name in required.iter().filter_map(Value::as_str) {
                if !record.contains_key(name) {
                    return Some(format!("{path}.{name}: required"));
                }
            }
        }
        let properties = s.get("properties").and_then(Value::as_object);
        for (name, child) in record {
            let child_path = format!("{path}.{name}");
            if let Some(sub) = properties.and_then(|p| p.get(name)) {
                if let Some(e) = self.check(sub, child, &child_path, file) {
                    return Some(e);
                }
            } else if let Some(extra) = s.get("additionalProperties")
                && let Some(e) = self.check(extra, child, &child_path, file)
            {
                return Some(e);
            }
            if let Some(names) = s.get("propertyNames")
                && let Some(e) = self.check(names, &Value::String(name.clone()), &format!("{path}{{{name}}}"), file)
            {
                return Some(e);
            }
        }
        None
    }
}

fn audit(node: &Value, at: &str) -> Result<(), String> {
    let Value::Object(map) = node else { return Ok(()) };
    for (key, value) in map {
        if !KEYWORDS.contains(&key.as_str()) {
            return Err(format!("{at}: unsupported schema keyword \"{key}\""));
        }
        match key.as_str() {
            "properties" | "$defs" => {
                if let Value::Object(children) = value {
                    for (name, child) in children {
                        audit(child, &format!("{at}/{key}/{name}"))?;
                    }
                }
            }
            "allOf" | "anyOf" | "oneOf" => {
                if let Value::Array(children) = value {
                    for (i, child) in children.iter().enumerate() {
                        audit(child, &format!("{at}/{key}/{i}"))?;
                    }
                }
            }
            "items" | "additionalProperties" | "propertyNames" => audit(value, &format!("{at}/{key}"))?,
            "pattern" => {
                let p = value.as_str().unwrap_or("");
                if p != UUID_PATTERN && p != ERROR_CODE_PATTERN {
                    return Err(format!("{at}: unsupported pattern {p}"));
                }
            }
            _ => {}
        }
    }
    Ok(())
}

/// The two patterns the pty/v1 schemas use; `audit` refuses any other.
fn pattern_matches(pattern: &str, text: &str) -> bool {
    match pattern {
        UUID_PATTERN => crate::frame::is_uuid(text),
        ERROR_CODE_PATTERN => text.len() > 2 && text.starts_with("E_") && text[2..].bytes().all(|b| b.is_ascii_uppercase() || b == b'_'),
        _ => false,
    }
}

/// JSON Schema types with JavaScript number semantics: an integer is a safe integer.
fn type_matches(ty: &str, value: &Value) -> bool {
    match ty {
        "null" => value.is_null(),
        "boolean" => value.is_boolean(),
        "string" => value.is_string(),
        "number" => value.is_number(),
        "integer" => as_safe_integer(value).is_some(),
        "array" => value.is_array(),
        "object" => value.is_object(),
        _ => false,
    }
}

/// The value as an integer when JavaScript's Number.isSafeInteger would accept it.
pub fn as_safe_integer(value: &Value) -> Option<i64> {
    let n = value.as_f64()?;
    if n.fract() != 0.0 || n.abs() > MAX_SAFE {
        return None;
    }
    if let Some(i) = value.as_i64() {
        return Some(i);
    }
    Some(n as i64)
}

fn deep_equal(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => x.as_f64() == y.as_f64(),
        (Value::Array(x), Value::Array(y)) => x.len() == y.len() && x.iter().zip(y).all(|(p, q)| deep_equal(p, q)),
        (Value::Object(x), Value::Object(y)) => x.len() == y.len() && x.iter().all(|(k, v)| y.get(k).is_some_and(|w| deep_equal(v, w))),
        _ => a == b,
    }
}

#[cfg(test)]
#[path = "tests/schema.test.rs"]
mod tests;

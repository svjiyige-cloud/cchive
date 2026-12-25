use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::io::{BufRead, Read};
use std::path::PathBuf;

#[derive(Clone, PartialEq, Serialize, Deserialize, Debug)]
pub struct Execution {
    pub agent: String,
    pub model: Option<String>,
    pub effort: Option<String>,
}

impl Execution {
    pub fn from_args(a: &Value) -> Result<Option<Self>, String> {
        let v = if let Some(e) = a.get("execution").filter(|e| !e.is_null()) {
            e.clone()
        } else if ["agent", "model", "effort"]
            .iter()
            .any(|k| a.get(k).is_some())
        {
            json!({"agent": a.get("agent").cloned().unwrap_or(json!("claude")), "model":a.get("model"), "effort":a.get("effort")})
        } else {
            return Ok(None);
        };
        let selection: Self = serde_json::from_value(v).map_err(|e| e.to_string())?;
        selection.validate()?;
        Ok(Some(selection))
    }

    pub fn validate(&self) -> Result<(), String> {
        if !matches!(self.agent.as_str(), "codex" | "claude") {
            return Err("未知 Agent".into());
        }
        if let Some(m) = &self.model {
            if m.len() > 128
                || !m.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
                || !m
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || "._:/+[]-".contains(c))
            {
                return Err("模型 ID 格式无效".into());
            }
        }
        match self.effort.as_deref() {
            None | Some("low" | "medium" | "high" | "xhigh" | "max") => Ok(()),
            Some("ultra" | "persistent") if self.agent == "codex" => Ok(()),
            _ => Err("推理强度无效".into()),
        }
    }

    pub fn saved(sid: &str) -> Option<Self> {
        let file = std::fs::File::open(crate::store::session_jsonl_path(sid)?).ok()?;
        let mut line = String::new();
        std::io::BufReader::new(file.take(4096))
            .read_line(&mut line)
            .ok()?;
        let row: Value = serde_json::from_str(&line).ok()?;
        if row["type"] != "system" || row["execution"]["agent"] != "codex" {
            return None;
        }
        Self::from_args(&row).ok().flatten()
    }

    pub fn check_reuse(requested: Option<&Self>, current: Option<&Self>) -> Result<(), String> {
        if requested.is_some() && requested != current {
            return Err("运行中的会话配置不同，请新建会话".into());
        }
        Ok(())
    }
}

pub fn executable(name: &str, path: &str) -> Result<PathBuf, String> {
    let exe = format!("{}{}", name, std::env::consts::EXE_SUFFIX);
    let explicit = std::env::var_os(format!("CCHIVE_{}", name.to_uppercase()));
    let found = explicit.map(PathBuf::from).or_else(|| {
        std::env::split_paths(path)
            .filter(|p| p.is_absolute())
            .map(|p| p.join(&exe))
            .find(|p| p.is_file())
    });
    found
        .filter(|p| p.is_file())
        .ok_or_else(|| format!("找不到 {name}，请先安装并检查 PATH"))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn execution_contract() {
        let e = Execution::from_args(
            &json!({"execution":{"agent":"codex","model":"gpt-6.3-astra","effort":"high"}}),
        )
        .unwrap();
        assert!(Execution::check_reuse(e.as_ref(), None).is_err());
        assert!(Execution::check_reuse(None, e.as_ref()).is_ok());
        for invalid in [
            json!({"agent":"other"}),
            json!({"model":"--help"}),
            json!({"agent":"claude","effort":"ultra"}),
        ] {
            assert!(Execution::from_args(&invalid).is_err());
        }
    }
}

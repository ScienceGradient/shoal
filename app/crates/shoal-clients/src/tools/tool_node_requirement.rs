//! Node version check before an upgrade. Once a new release of an npm package raises its Node requirement in
//! `engines.node` (OpenClaw needs 24.16+ from 2026.9.3 on), an upgrade with an old Node is bound to fail:
//! OpenClaw's own `update` preflight and the package's preinstall both refuse, and a package with no check of
//! its own is installed by npm anyway and then does not run. So the "Apps" page flags this ahead of time and
//! offers no upgrade button, and the check runs once more right before an upgrade. Whatever cannot be
//! recognized or looked up is let through.

use super::*;

/// A mismatch between the Node the new version requires and the Node the upgrade would use.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct NodeRequirementGap {
    /// The `engines.node` of the target version, shown as is.
    required: String,
    /// The version of the node the upgrade would use (without the `v`).
    current: String,
}

/// Tells whether an upgrade to `target` would be blocked by the Node version. It only looks at npm packages
/// whose default install is run by node.
pub(super) async fn update_node_gap(
    client: &reqwest::Client,
    tool: &str,
    target: &str,
) -> Option<NodeRequirementGap> {
    let package = npm_package_for(tool)?;
    // The official MiniMax Code installer brings its own Node when the system Node falls short.
    if tool == "mcode" {
        return None;
    }
    #[cfg(target_os = "windows")]
    if wsl_distro_for_tool(tool).is_some() {
        return None;
    }
    let owned = tool.to_string();
    let current = tokio::task::spawn_blocking(move || update_node_version(&owned))
        .await
        .ok()??;
    let required = fetch_engines_node(client, package, target).await?;
    match node_range_satisfied(&required, &current) {
        Some(false) => Some(NodeRequirementGap { required, current }),
        _ => None,
    }
}

/// The check run right before an upgrade. The target is `latest` (`npm i -g <pkg>@latest` and the stable
/// channel of each tool's self-update).
pub(super) async fn ensure_update_node(tool: &str) -> Result<(), String> {
    let Some(package) = npm_package_for(tool) else {
        return Ok(());
    };
    let client = shoal_base::http_client::get();
    let Some(latest) = fetch_npm_dist_tags(&client, package)
        .await
        .and_then(|tags| tags.get("latest")?.as_str().map(str::to_string))
    else {
        return Ok(());
    };
    match update_node_gap(&client, tool, &latest).await {
        Some(gap) => {
            let name = tool_display_name(tool);
            Err(format!(
                "{name} {latest} requires Node {}, but this installation runs on Node {}. Upgrade Node first, then update {name}.",
                gap.required, gap.current
            ))
        }
        None => Ok(()),
    }
}

/// The version of the node used when the default install is upgraded. The node is found the same way as for
/// the anchored upgrade: first next to the install, then on PATH. Returns None when the default install is
/// not run by node (a native binary, managed by Homebrew, or bun).
fn update_node_version(tool: &str) -> Option<String> {
    let installs = enumerate_tool_installations(tool);
    let inst = default_install(&installs)?;
    let real = inst.real.to_string_lossy();
    if !real.replace('\\', "/").contains("/node_modules/") || inst.source == "bun" {
        return None;
    }
    #[cfg(not(target_os = "windows"))]
    if is_brew_managed_path(&real) {
        return None;
    }

    let sibling = Path::new(&inst.path)
        .parent()
        .map(|dir| {
            dir.join(if cfg!(target_os = "windows") {
                "node.exe"
            } else {
                "node"
            })
        })
        .filter(|node| node.is_file());
    let node = match sibling {
        Some(node) => node,
        None => resolve_path_default(
            "node",
            CommandDeadline::from_timeout(Some(INSTALL_PROBE_TIMEOUT)),
        )
        .ok()
        .flatten()?,
    };
    let dir = node.parent()?;
    #[cfg(not(target_os = "windows"))]
    let path = prepend_search_dir_to_path(dir, &effective_path_os().unwrap_or_default());
    #[cfg(target_os = "windows")]
    let path = format!("{};{}", dir.display(), effective_path_string());
    let output = run_probe_version_command(&node, &path).ok()?;
    if !output.status.success() {
        return None;
    }
    let text = decode_command_output(&output.stdout);
    VERSION_RE.find(&text).map(|m| m.as_str().to_string())
}

/// Reads the `engines.node` of `<package>@<version>`. This is the metadata of a single version, not the whole
/// packument.
async fn fetch_engines_node(
    client: &reqwest::Client,
    package: &str,
    version: &str,
) -> Option<String> {
    let url = format!(
        "https://registry.npmjs.org/{}/{version}",
        package.replace('/', "%2f")
    );
    let json = client
        .get(url)
        .timeout(LATEST_PROBE_TIMEOUT)
        .send()
        .await
        .ok()?
        .json::<serde_json::Value>()
        .await
        .ok()?;
    let range = json.get("engines")?.get("node")?.as_str()?.trim();
    (!range.is_empty()).then(|| range.to_string())
}

type Core = [u64; 3];

#[derive(Debug, Clone, Copy)]
enum Bound {
    Ge(Core),
    Gt(Core),
    Le(Core),
    Lt(Core),
}

impl Bound {
    fn admits(self, v: Core) -> bool {
        match self {
            Bound::Ge(b) => v >= b,
            Bound::Gt(b) => v > b,
            Bound::Le(b) => v <= b,
            Bound::Lt(b) => v < b,
        }
    }
}

/// Checks whether `version` satisfies the npm version range `range`. Supports comparators, `^`, `~`, x
/// wildcards, `a - b` and `||`. Syntax it does not recognize returns None, and the caller lets that through
/// as "not sure".
fn node_range_satisfied(range: &str, version: &str) -> Option<bool> {
    let (version, _) = parse_semver(version.trim().trim_start_matches('v'))?;
    let mut unknown = false;
    for set in range.split("||") {
        match comparator_set_admits(set, version) {
            Some(true) => return Some(true),
            Some(false) => {}
            None => unknown = true,
        }
    }
    (!unknown).then_some(false)
}

fn comparator_set_admits(set: &str, version: Core) -> Option<bool> {
    let tokens: Vec<&str> = set.split_whitespace().collect();
    let mut bounds = Vec::new();
    if let [low, "-", high] = tokens.as_slice() {
        bounds.extend(comparator(">=", &parse_partial(low)?)?);
        bounds.extend(comparator("<=", &parse_partial(high)?)?);
    } else {
        // A space between the comparator and the version, as in `>= 24`, is valid too.
        let mut pending: Option<&str> = None;
        for token in tokens {
            let (op, rest) = split_operator(token);
            let op = match pending.take() {
                Some(_) if !op.is_empty() => return None,
                Some(pending) => pending,
                None => op,
            };
            if rest.is_empty() {
                pending = Some(op);
                continue;
            }
            bounds.extend(comparator(op, &parse_partial(rest)?)?);
        }
        if pending.is_some() {
            return None;
        }
    }
    Some(bounds.into_iter().all(|bound| bound.admits(version)))
}

fn split_operator(token: &str) -> (&str, &str) {
    for op in [">=", "<=", ">", "<", "=", "^", "~"] {
        if let Some(rest) = token.strip_prefix(op) {
            return (op, rest);
        }
    }
    ("", token)
}

/// Parses `24` / `24.16` / `24.16.0` / `24.x` / `*` into the segments that were written out; a `v` prefix and
/// a prerelease segment are ignored.
fn parse_partial(raw: &str) -> Option<Vec<u64>> {
    let core = raw.trim_start_matches('v').split(['-', '+']).next()?;
    let mut parts = Vec::new();
    for segment in core.split('.') {
        if matches!(segment, "x" | "X" | "*") {
            break;
        }
        parts.push(segment.parse().ok()?);
    }
    (parts.len() <= 3).then_some(parts)
}

fn comparator(op: &str, parts: &[u64]) -> Option<Vec<Bound>> {
    let at = |i: usize| parts.get(i).copied().unwrap_or(0);
    let floor = [at(0), at(1), at(2)];
    // Add 1 to the last segment written and zero what follows: `24` -> 25.0.0, `24.16` -> 24.17.0.
    let next = || {
        let mut core = floor;
        core[parts.len() - 1] += 1;
        for slot in core.iter_mut().skip(parts.len()) {
            *slot = 0;
        }
        core
    };
    let exact = parts.len() == 3;
    if parts.is_empty() {
        return matches!(op, "" | "=" | ">=" | "<=" | "^" | "~").then(Vec::new);
    }
    Some(match op {
        "" | "=" if exact => vec![Bound::Ge(floor), Bound::Le(floor)],
        "" | "=" => vec![Bound::Ge(floor), Bound::Lt(next())],
        ">=" => vec![Bound::Ge(floor)],
        ">" if exact => vec![Bound::Gt(floor)],
        ">" => vec![Bound::Ge(next())],
        "<" => vec![Bound::Lt(floor)],
        "<=" if exact => vec![Bound::Le(floor)],
        "<=" => vec![Bound::Lt(next())],
        "~" if parts.len() == 1 => vec![Bound::Ge(floor), Bound::Lt([at(0) + 1, 0, 0])],
        "~" => vec![Bound::Ge(floor), Bound::Lt([at(0), at(1) + 1, 0])],
        "^" => {
            let upper = if at(0) > 0 || parts.len() == 1 {
                [at(0) + 1, 0, 0]
            } else if at(1) > 0 || parts.len() == 2 {
                [0, at(1) + 1, 0]
            } else {
                [0, 0, at(2) + 1]
            };
            vec![Bound::Ge(floor), Bound::Lt(upper)]
        }
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn openclaw_range_rejects_node_22_and_admits_24_and_26() {
        let range = ">=24.16.0 <25 || >=26.1.0";
        assert_eq!(node_range_satisfied(range, "22.23.2"), Some(false));
        assert_eq!(node_range_satisfied(range, "v24.15.9"), Some(false));
        assert_eq!(node_range_satisfied(range, "24.16.0"), Some(true));
        assert_eq!(node_range_satisfied(range, "25.0.0"), Some(false));
        assert_eq!(node_range_satisfied(range, "26.1.0"), Some(true));
    }

    #[test]
    fn common_engine_ranges() {
        assert_eq!(node_range_satisfied(">=20", "20.0.0"), Some(true));
        assert_eq!(node_range_satisfied(">=20", "18.20.8"), Some(false));
        assert_eq!(node_range_satisfied(">= 22.0.0", "22.1.0"), Some(true));
        assert_eq!(
            node_range_satisfied("^20.19.0 || >=22.12.0", "21.0.0"),
            Some(false)
        );
        assert_eq!(
            node_range_satisfied("^20.19.0 || >=22.12.0", "20.19.4"),
            Some(true)
        );
        assert_eq!(node_range_satisfied("~18.17", "18.18.0"), Some(false));
        assert_eq!(node_range_satisfied("18.x", "18.20.8"), Some(true));
        assert_eq!(node_range_satisfied("18 - 20", "20.9.0"), Some(true));
        assert_eq!(node_range_satisfied("18 - 20", "21.0.0"), Some(false));
        assert_eq!(node_range_satisfied(">18", "18.9.0"), Some(false));
        assert_eq!(node_range_satisfied("<=20", "20.9.0"), Some(true));
        assert_eq!(node_range_satisfied("*", "4.0.0"), Some(true));
        assert_eq!(node_range_satisfied("^0.2.3", "0.3.0"), Some(false));
    }

    #[test]
    fn unknown_syntax_never_blocks() {
        assert_eq!(node_range_satisfied("node >= 20", "18.0.0"), None);
        assert_eq!(node_range_satisfied(">=", "18.0.0"), None);
        // When one side is not recognized and the other is satisfied, the range still counts as satisfied.
        assert_eq!(node_range_satisfied("lts/* || >=18", "20.0.0"), Some(true));
        assert_eq!(node_range_satisfied(">=20", "not-a-version"), None);
    }
}

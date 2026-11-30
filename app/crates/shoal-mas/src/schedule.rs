//! The scheduler of several agents on this computer: the person gives a policy (a budget, a formation, how many
//! at once, when to stop), the scheduler starts and stops sessions by it, and the person walks away.
//!
//! The policy is the permission: the scheduler does only what the person wrote down. How many starts, how many
//! routes and which one is dropped are never its own to decide.
//!
//! The formations are the site's: a race (several tries, the best kept), a relay (on from the best so far), a pair
//! (two sessions taking turns on one route), a split (a large problem as sub-problems, a route each), an audit
//! (another route that checks the others independently), and open exploration that drops nothing. The best one
//! differs between opening a problem, a bottleneck and a dispute, so it can be changed while running, from the
//! next step on.
//!
//! Only decisions are here, no side effects: `plan` reads the routes' tree and the budget and says what to do
//! next, `stop` says whether to stop. Opening a route, starting a client, deleting a branch and opening a
//! sub-problem are done by the shell's commands from those two answers, so this layer is tested by itself.

use serde::{Deserialize, Serialize};

use super::local_mas::RouteNow;

/// 人写下的策略，存在课题里（`.local-mas.json` 的 `plan`）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Plan {
    /// 队形：下一步怎么开路线
    pub mode: Mode,
    /// 最多同时跑几个会话
    pub parallel: usize,
    /// 最多开几条路线（含已经结束、被删的）
    pub rounds: usize,
    /// 预算：这一次运行最多跑多少分钟
    pub minutes: u64,
    /// 停下条件：最好的分数达到它
    #[serde(default)]
    pub target: Option<f64>,
    /// 默认让哪个客户端跑（这条列表空的时候）
    #[serde(default = "default_client")]
    pub client: String,
    /// 客户端轮流用：第 i 条路线（结对是第 i 棒）用 `clients[i % len]`。空就是都用 `client`
    #[serde(default)]
    pub clients: Vec<String>,
    /// token 预算：这一次运行所有会话加起来最多多少（输入+输出）。0 表示不限
    #[serde(default)]
    pub tokens: u64,
    /// 角色，按顺序轮着给新路线（拆解式没有子问题列表时，也拿它当子问题）
    #[serde(default)]
    pub roles: Vec<String>,
    /// 赛马：只留最好的几条
    #[serde(default = "default_keep")]
    pub keep: usize,
    /// 给每一条路线的额外要求，原样写进它的笔记
    #[serde(default)]
    pub brief: String,
    /// 拆解：子问题，每个开成一个 Issue、一条路线
    #[serde(default)]
    pub parts: Vec<String>,
    /// 结对：一条路线上轮几棒
    #[serde(default = "default_turns")]
    pub turns: usize,
    /// 什么时候请另一条路线独立核实一个结论
    #[serde(default)]
    pub audit: AuditWhen,
}

fn default_keep() -> usize {
    2
}

fn default_turns() -> usize {
    4
}

fn default_client() -> String {
    "claude".into()
}

impl Default for Plan {
    fn default() -> Self {
        Self {
            mode: Mode::Race,
            parallel: 2,
            rounds: 4,
            minutes: 40,
            target: None,
            client: default_client(),
            clients: Vec::new(),
            tokens: 0,
            roles: vec!["explore".into()],
            keep: default_keep(),
            brief: String::new(),
            parts: Vec::new(),
            turns: default_turns(),
            audit: AuditWhen::Best,
        }
    }
}

/// 队形。`explore`/`compete`/`relais`/`divide` 是旧名，读旧课题时照样认。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Mode {
    /// 发散：都从主干分，各试各的，不淘汰
    #[serde(alias = "explore", alias = "divide")]
    Spread,
    /// 赛马：都从主干分，只留最好的 `keep` 条
    #[serde(alias = "compete", alias = "audit")]
    Race,
    /// 接力：每一棒从当前最好的那条再分一条
    #[serde(alias = "relais")]
    Relay,
    /// 结对：一条路线，两个会话轮流，一棒做完下一棒接着
    Pair,
    /// 拆解：每个子问题一个 Issue、一条路线
    Split,
}

/// 第 `i` 条路线（结对是第 `i` 棒）用哪个客户端：`clients` 轮流用，空就是默认的那个。
pub fn client_for(plan: &Plan, i: usize) -> String {
    if plan.clients.is_empty() {
        return plan.client.clone();
    }
    plan.clients[i % plan.clients.len()].clone()
}

/// 什么时候请另一条路线来独立核实一个结论。审计不属于队形：赛马要采信赢家、接力要接上一棒、拆解要把几片
/// 合起来，都是采信一个结论，所以每种队形都能配。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum AuditWhen {
    /// 不审
    #[default]
    Off,
    /// 只审当前最好的那条：要被采信的结论先有人核过
    Best,
    /// 每条有分数的都审一遍
    All,
}

/// 调度器这一次运行的状态，存进课题，关掉页面再打开接着跑。
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Run {
    /// 这一次运行开始的时刻，ms since the epoch
    pub started: u64,
    /// 累计跑过的时间，ms。预算按它算，不按墙钟：工作台关着的那些钟头不算
    #[serde(default)]
    pub used_ms: u64,
    /// 这一次运行各会话加起来用掉的 token（输入+输出），每拍从会话用量里重算
    #[serde(default)]
    pub used_tokens: u64,
    /// 上一拍的时刻，ms since the epoch。两次之间的空档太大（关过应用）就不计入
    #[serde(default)]
    pub last_tick: u64,
    /// 已经开过几条路线
    pub opened: usize,
    /// 已经删掉的路线
    pub dropped: Vec<String>,
    /// 停下来的原因；空表示还在跑
    pub stopped: Option<String>,
    /// 每一步做完记一行
    pub log: Vec<String>,
    /// 结对：在轮流的那条路线，和已经交过几棒
    #[serde(default)]
    pub pair: Option<PairRun>,
    /// 拆解：已经开成 Issue 的子问题（按 `parts` 的顺序），值是它的编号
    #[serde(default)]
    pub issues: Vec<u64>,
    /// 审计：已经被审过的路线
    #[serde(default)]
    pub audited: Vec<String>,
    /// 连续几次没能把这一步做完。做成了就清零；到三次就停下，把原因写进 stopped，而不是每五秒重试下去
    #[serde(default)]
    pub tries: u32,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PairRun {
    pub route: String,
    pub turns: usize,
}

/// 调度器要做的下一件事。
#[derive(Debug, Clone, PartialEq)]
pub enum Step {
    /// 开一条路线，从 `from` 分出来（`None` 是主干），做 `issue` 那件事，角色是 `role`
    Open {
        from: Option<String>,
        role: String,
        issue: Option<u64>,
    },
    /// 在已有的路线上再起一棒（结对）：路线本身不变，起一个新会话接着上一棒
    Turn { route: String, role: String },
    /// 把一个子问题开成 Issue（拆解），之后再给它开路线
    Part { index: usize, title: String },
    /// 另起一条路线核实 `of`（审计），结果作为对 `of` 的判定
    Audit { of: String },
    /// 删掉这条路线（赛马淘汰）
    Drop { name: String },
    /// 什么都不做，等有会话结束
    Wait,
}

/// 一条路线的分数：它最后一次判定过了，就是那个数。
fn score(route: &RouteNow) -> Option<f64> {
    if route.status.as_deref() != Some("success") {
        return None;
    }
    route.said.as_deref().and_then(last_number)
}

/// The last number in what a check said (`local_mas::number`, which this mirrors for the plan's own reading).
fn last_number(said: &str) -> Option<f64> {
    said.split(|c: char| c.is_whitespace() || c == ':' || c == '=')
        .filter(|w| !w.is_empty())
        .filter_map(|w| {
            let w = w.trim_matches(|c: char| c == ',' || c == ';' || c == ')' || c == '(');
            w.parse::<f64>().ok()
        })
        .next_back()
}

/// 两个分数里哪个更好
fn better(a: f64, b: f64, lower: bool) -> bool {
    if lower {
        a < b
    } else {
        a > b
    }
}

/// 最好的那条：有分数、没被删的里面方向对的
fn best<'a>(routes: &'a [&'a RouteNow], lower: bool) -> Option<&'a RouteNow> {
    routes
        .iter()
        .copied()
        .filter(|r| !r.dropped)
        .filter_map(|r| score(r).map(|s| (r, s)))
        .reduce(|a, b| if better(b.1, a.1, lower) { b } else { a })
        .map(|(r, _)| r)
}

/// 该不该停，停的话为什么。`elapsed_ms` 是这次运行**真的跑过**的时间（`Run::used_ms`），不是墙钟。
pub fn stop(
    plan: &Plan,
    run: &Run,
    routes: &[RouteNow],
    elapsed_ms: u64,
    lower: bool,
) -> Option<String> {
    if run.stopped.is_some() {
        return run.stopped.clone();
    }
    if let Some(target) = plan.target {
        let reached = routes
            .iter()
            .filter(|r| !r.dropped)
            .filter_map(score)
            .any(|s| if lower { s <= target } else { s >= target });
        if reached {
            return Some(format!("best reached {target}"));
        }
    }
    if plan.tokens > 0 && run.used_tokens >= plan.tokens {
        return Some(format!("{} tokens used", plan.tokens));
    }
    if elapsed_ms >= plan.minutes.saturating_mul(60_000) {
        return Some(format!("{} minutes used", plan.minutes));
    }
    // 结对用的是棒数，不是路线数
    if plan.mode == Mode::Pair {
        if let Some(p) = &run.pair {
            if p.turns >= plan.turns.max(1) {
                return Some(format!("{} turns taken on {}", p.turns, p.route));
            }
        }
        return None;
    }
    if run.opened >= plan.rounds {
        return Some(format!("{} routes opened", plan.rounds));
    }
    None
}

/// 要不要请一条路线去核实另一个结论，要的话是哪条。
///
/// 只挑「有分数、还没审过、不是审计路线自己、不在跑」的；`Best` 只在当前最好那条还没被审过时给出一条。
/// 没有可审的就不给，队形照常往下走——所以审计不会让一场运行卡住，一开始没有结论可审时它只是不出现。
fn audit_step(
    plan: &Plan,
    run: &Run,
    alive: &[&RouteNow],
    running: &[String],
    lower: bool,
) -> Option<Step> {
    if plan.audit == AuditWhen::Off {
        return None;
    }
    if running.len() >= plan.parallel || run.opened >= plan.rounds {
        return None;
    }
    let pool: Vec<&RouteNow> = match plan.audit {
        AuditWhen::Off => return None,
        AuditWhen::All => alive.to_vec(),
        AuditWhen::Best => best(alive, lower).into_iter().collect(),
    };
    pool.into_iter()
        .filter(|r| score(r).is_some())
        .filter(|r| !run.audited.contains(&r.name))
        .filter(|r| !r.name.starts_with("audit-"))
        .filter(|r| !running.contains(&r.name))
        .min_by(|a, b| a.name.cmp(&b.name))
        .map(|r| Step::Audit { of: r.name.clone() })
}

/// 下一步做什么。
///
/// `running` 是此刻真的在跑的路线名（工作树里还有活着的会话）。新会话只在有空位、也还有轮次时起。
pub fn plan(plan: &Plan, run: &Run, routes: &[RouteNow], running: &[String], lower: bool) -> Step {
    let alive: Vec<&RouteNow> = routes.iter().filter(|r| !r.dropped).collect();
    let role = |n: usize| {
        if plan.roles.is_empty() {
            "explore".to_string()
        } else {
            plan.roles[n % plan.roles.len()].clone()
        }
    };

    // 审计先于换新路线：一个要被采信的结论，先有人核过。哪种队形都适用（`plan.audit`）
    if let Some(step) = audit_step(plan, run, &alive, running, lower) {
        return step;
    }

    // 赛马：先淘汰。该不该淘汰看「还活着几条」；能淘汰谁只看「已经判过、而且不在跑」的那些——在跑的还有机会
    if plan.mode == Mode::Race && alive.len() > plan.keep.max(1) {
        // a route an audit disagreed with is out first: its claim is the one in doubt
        let doubted = alive
            .iter()
            .copied()
            .filter(|r| !running.contains(&r.name))
            .find(|r| r.audit.as_ref().is_some_and(|a| !a.ok));
        if let Some(r) = doubted {
            return Step::Drop {
                name: r.name.clone(),
            };
        }
        let worst = alive
            .iter()
            .copied()
            .filter(|r| !running.contains(&r.name))
            .filter_map(|r| score(r).map(|s| (r, s)))
            .reduce(|a, b| if better(a.1, b.1, lower) { b } else { a });
        if let Some((worst, _)) = worst {
            return Step::Drop {
                name: worst.name.clone(),
            };
        }
    }

    match plan.mode {
        // 结对：一条路线，一次只有一个会话在上面（两个会话同一个工作树会踩文件），上一棒结束了下一棒接
        Mode::Pair => {
            let Some(pair) = &run.pair else {
                return Step::Open {
                    from: None,
                    role: role(0),
                    issue: None,
                };
            };
            if running.contains(&pair.route) || pair.turns >= plan.turns.max(1) {
                return Step::Wait;
            }
            Step::Turn {
                route: pair.route.clone(),
                role: role(pair.turns),
            }
        }

        // 拆解：先把子问题一个个开成 Issue，再每个开一条路线
        Mode::Split => {
            let parts = if plan.parts.is_empty() {
                &plan.roles
            } else {
                &plan.parts
            };
            if run.issues.len() < parts.len() {
                let index = run.issues.len();
                return Step::Part {
                    index,
                    title: parts[index].clone(),
                };
            }
            if run.opened >= plan.rounds.max(parts.len()) || running.len() >= plan.parallel {
                return Step::Wait;
            }
            // 第几个子问题还没有路线
            match run.issues.get(run.opened) {
                Some(&issue) => Step::Open {
                    from: None,
                    role: parts
                        .get(run.opened)
                        .cloned()
                        .unwrap_or_else(|| role(run.opened)),
                    issue: Some(issue),
                },
                None => Step::Wait,
            }
        }

        Mode::Spread | Mode::Race | Mode::Relay => {
            if run.opened >= plan.rounds || running.len() >= plan.parallel {
                return Step::Wait;
            }
            let from = match plan.mode {
                // a route grown from the best one so far, so the next agent starts where the last got to
                Mode::Relay => best(&alive, lower).map(|r| r.name.clone()),
                _ => None,
            };
            Step::Open {
                from,
                role: role(run.opened),
                issue: None,
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn route(name: &str, said: Option<&str>, status: Option<&str>) -> RouteNow {
        RouteNow {
            name: name.into(),
            branch: name.into(),
            commits: 1,
            from: None,
            depth: 0,
            dropped: false,
            dirty: false,
            last: None,
            last_at: None,
            behind: 0,
            by: None,
            status: status.map(str::to_string),
            said: said.map(str::to_string),
            audit: None,
            issue: Some(1),
            sha: Some("abc123".into()),
        }
    }

    /// A plan for the formation's own tests: auditing off, so what a test sees is the formation's step. The tests
    /// about auditing turn it on themselves.
    fn plan_of(mode: Mode, parallel: usize, rounds: usize) -> Plan {
        Plan {
            mode,
            parallel,
            rounds,
            audit: AuditWhen::Off,
            ..Default::default()
        }
    }

    fn open(from: Option<&str>, role: &str) -> Step {
        Step::Open {
            from: from.map(str::to_string),
            role: role.into(),
            issue: None,
        }
    }

    #[test]
    fn the_budget_is_the_whole_stop_rule() {
        let p = Plan {
            minutes: 10,
            rounds: 99,
            ..Default::default()
        };
        let run = Run::default();
        assert_eq!(stop(&p, &run, &[], 9 * 60_000, true), None);
        assert!(stop(&p, &run, &[], 10 * 60_000, true)
            .unwrap()
            .contains("10 minutes"));
    }

    #[test]
    fn a_target_stops_it_on_the_right_side() {
        let p = Plan {
            target: Some(5.0),
            minutes: 999,
            rounds: 99,
            ..Default::default()
        };
        let run = Run::default();
        let high = vec![route("a", Some("6.0"), Some("success"))];
        let low = vec![route("a", Some("4.9"), Some("success"))];
        assert_eq!(stop(&p, &run, &high, 0, true), None);
        assert!(stop(&p, &run, &low, 0, true).is_some());
        assert!(stop(&p, &run, &high, 0, false).is_some());
        assert_eq!(stop(&p, &run, &low, 0, false), None);
    }

    #[test]
    fn older_projects_mode_names_still_read() {
        for (old, new) in [
            ("explore", Mode::Spread),
            ("divide", Mode::Spread),
            ("compete", Mode::Race),
            ("relais", Mode::Relay),
        ] {
            let m: Mode = serde_json::from_value(serde_json::json!(old)).unwrap();
            assert_eq!(m, new, "{old}");
        }
    }

    #[test]
    fn spread_opens_from_the_trunk_while_there_is_room() {
        let p = plan_of(Mode::Spread, 2, 4);
        let run = Run::default();
        assert_eq!(plan(&p, &run, &[], &[], true), open(None, "explore"));
        assert_eq!(
            plan(&p, &run, &[], &["a".into(), "b".into()], true),
            Step::Wait
        );
    }

    #[test]
    fn spread_gives_each_route_its_own_role_in_turn() {
        let p = Plan {
            mode: Mode::Spread,
            parallel: 4,
            rounds: 4,
            roles: vec!["fast".into(), "careful".into()],
            audit: AuditWhen::Off,
            ..Default::default()
        };
        let at = |opened| Run {
            opened,
            ..Default::default()
        };
        assert_eq!(plan(&p, &at(0), &[], &[], true), open(None, "fast"));
        assert_eq!(plan(&p, &at(1), &[], &[], true), open(None, "careful"));
        assert_eq!(plan(&p, &at(2), &[], &[], true), open(None, "fast"));
    }

    #[test]
    fn relay_grows_from_the_best_route() {
        let p = plan_of(Mode::Relay, 2, 4);
        let run = Run::default();
        assert_eq!(plan(&p, &run, &[], &[], true), open(None, "explore"));
        let routes = vec![
            route("a", Some("6.0"), Some("success")),
            route("b", Some("5.2"), Some("success")),
            route("c", Some("7.0"), Some("failure")),
        ];
        assert_eq!(
            plan(&p, &run, &routes, &[], true),
            open(Some("b"), "explore")
        );
        assert_eq!(
            plan(&p, &run, &routes, &[], false),
            open(Some("a"), "explore")
        );
    }

    #[test]
    fn race_drops_the_worst_but_never_one_still_at_work() {
        let p = plan_of(Mode::Race, 2, 9);
        let run = Run {
            opened: 5,
            ..Default::default()
        };
        let routes = vec![
            route("a", Some("5.0"), Some("success")),
            route("b", Some("6.0"), Some("success")),
            route("c", Some("7.0"), Some("success")),
        ];
        assert_eq!(
            plan(&p, &run, &routes, &[], true),
            Step::Drop { name: "c".into() }
        );
        assert_eq!(
            plan(&p, &run, &routes, &["c".into()], true),
            Step::Drop { name: "b".into() }
        );
    }

    #[test]
    fn pair_takes_turns_on_one_route_one_at_a_time() {
        let p = Plan {
            mode: Mode::Pair,
            turns: 3,
            roles: vec!["write".into(), "review".into()],
            audit: AuditWhen::Off,
            ..Default::default()
        };
        // nothing yet: open the route
        assert_eq!(
            plan(&p, &Run::default(), &[], &[], true),
            open(None, "write")
        );
        let at = |turns| Run {
            pair: Some(PairRun {
                route: "r1".into(),
                turns,
            }),
            ..Default::default()
        };
        // the first turn still at work: wait for it, never a second session on the same worktree
        assert_eq!(plan(&p, &at(1), &[], &["r1".into()], true), Step::Wait);
        // done: the next turn, the next role
        assert_eq!(
            plan(&p, &at(1), &[], &[], true),
            Step::Turn {
                route: "r1".into(),
                role: "review".into()
            }
        );
        // three turns taken: the end
        assert_eq!(plan(&p, &at(3), &[], &[], true), Step::Wait);
        assert!(stop(&p, &at(3), &[], 0, true).unwrap().contains("3 turns"));
        assert_eq!(stop(&p, &at(2), &[], 0, true), None);
    }

    #[test]
    fn split_opens_an_issue_per_part_then_a_route_for_each() {
        let p = Plan {
            mode: Mode::Split,
            parallel: 2,
            rounds: 1,
            parts: vec!["left half".into(), "right half".into(), "join them".into()],
            ..Default::default()
        };
        assert_eq!(
            plan(&p, &Run::default(), &[], &[], true),
            Step::Part {
                index: 0,
                title: "left half".into()
            }
        );
        let issued = Run {
            issues: vec![2, 3, 4],
            ..Default::default()
        };
        assert_eq!(
            plan(&p, &issued, &[], &[], true),
            Step::Open {
                from: None,
                role: "left half".into(),
                issue: Some(2)
            }
        );
        // rounds is less than the parts: every part still gets its route
        let two = Run {
            issues: vec![2, 3, 4],
            opened: 2,
            ..Default::default()
        };
        assert_eq!(
            plan(&p, &two, &[], &[], true),
            Step::Open {
                from: None,
                role: "join them".into(),
                issue: Some(4)
            }
        );
        let all = Run {
            issues: vec![2, 3, 4],
            opened: 3,
            ..Default::default()
        };
        assert_eq!(plan(&p, &all, &[], &[], true), Step::Wait);
    }

    #[test]
    fn audit_is_a_setting_on_any_formation_not_a_formation() {
        // a race with auditing off: no audit at all
        let off = Plan {
            audit: AuditWhen::Off,
            ..plan_of(Mode::Race, 2, 9)
        };
        let routes = vec![route("r1", Some("5.0"), Some("success"))];
        assert_eq!(
            plan(&off, &Run::default(), &routes, &[], true),
            open(None, "explore")
        );

        // with it on, the claim comes before anything new: the best one is checked first
        let on = Plan {
            audit: AuditWhen::Best,
            ..plan_of(Mode::Spread, 2, 9)
        };
        assert_eq!(
            plan(&on, &Run::default(), &routes, &[], true),
            Step::Audit { of: "r1".into() }
        );
        // once audited, the formation carries on
        let done = Run {
            audited: vec!["r1".into()],
            ..Default::default()
        };
        assert_eq!(plan(&on, &done, &routes, &[], true), open(None, "explore"));
    }

    #[test]
    fn audit_best_follows_the_best_and_audit_all_checks_every_one() {
        let routes = vec![
            route("r1", Some("6.0"), Some("success")),
            route("r2", Some("5.0"), Some("success")),
        ];
        let best_only = Plan {
            audit: AuditWhen::Best,
            ..plan_of(Mode::Spread, 2, 9)
        };
        // lower is better: r2 is the best
        assert_eq!(
            plan(&best_only, &Run::default(), &routes, &[], true),
            Step::Audit { of: "r2".into() }
        );
        // r2 audited: nothing else to audit under Best, so the formation goes on
        let r2_done = Run {
            audited: vec!["r2".into()],
            ..Default::default()
        };
        assert_eq!(
            plan(&best_only, &r2_done, &routes, &[], true),
            open(None, "explore")
        );

        let every = Plan {
            audit: AuditWhen::All,
            ..plan_of(Mode::Spread, 2, 9)
        };
        assert_eq!(
            plan(&every, &r2_done, &routes, &[], true),
            Step::Audit { of: "r1".into() }
        );
    }

    #[test]
    fn auditing_never_blocks_a_run_that_has_nothing_to_audit() {
        // an audit setting on a project with no scores yet: the formation starts, nothing waits for an audit
        let p = Plan {
            audit: AuditWhen::All,
            ..plan_of(Mode::Race, 2, 4)
        };
        assert_eq!(
            plan(&p, &Run::default(), &[], &[], true),
            open(None, "explore")
        );
        // and a route still at work is not audited under its feet, nor is an audit route itself
        let routes = vec![
            route("r1", Some("5.0"), Some("success")),
            route("audit-r1", Some("5.0"), Some("success")),
        ];
        assert_eq!(
            plan(&p, &Run::default(), &routes, &["r1".into()], true),
            open(None, "explore")
        );
        let done = Run {
            audited: vec!["r1".into()],
            ..Default::default()
        };
        assert_eq!(plan(&p, &done, &routes, &[], true), open(None, "explore"));
    }

    #[test]
    fn race_drops_a_route_an_audit_disagreed_with_before_the_worst() {
        let p = Plan {
            audit: AuditWhen::Off,
            ..plan_of(Mode::Race, 2, 9)
        };
        let run = Run {
            opened: 5,
            ..Default::default()
        };
        let mut doubted = route("r2", Some("4.9"), Some("success"));
        doubted.audit = Some(super::super::local_mas::Audit {
            ok: false,
            said: "audit-r2: reran it, 6.1 not 4.9".into(),
        });
        let routes = vec![
            route("r1", Some("5.0"), Some("success")),
            doubted,
            route("r3", Some("7.0"), Some("success")),
        ];
        // r2 is the best by score, yet its claim is the one in doubt: it goes, not r3
        assert_eq!(
            plan(&p, &run, &routes, &[], true),
            Step::Drop { name: "r2".into() }
        );
    }

    #[test]
    fn switching_formation_mid_run_takes_effect_on_the_next_step() {
        // a race that has run a while: three routes, two opened by it
        let run = Run {
            opened: 3,
            ..Default::default()
        };
        let routes = vec![
            route("a", Some("5.0"), Some("success")),
            route("b", Some("6.0"), Some("success")),
        ];
        // switched to relay: the next route grows from the best, a
        let relay = plan_of(Mode::Relay, 2, 6);
        assert_eq!(
            plan(&relay, &run, &routes, &[], true),
            open(Some("a"), "explore")
        );
        // switched to audit: the routes it has get checked
        let audit = Plan {
            audit: AuditWhen::All,
            ..plan_of(Mode::Spread, 2, 6)
        };
        assert_eq!(
            plan(&audit, &run, &routes, &[], true),
            Step::Audit { of: "a".into() }
        );
    }

    #[test]
    fn the_token_budget_stops_it_too() {
        let p = Plan {
            tokens: 1_000,
            minutes: 999,
            rounds: 99,
            audit: AuditWhen::Off,
            ..Default::default()
        };
        let run = Run {
            used_tokens: 999,
            ..Default::default()
        };
        assert_eq!(stop(&p, &run, &[], 0, true), None);
        let run = Run {
            used_tokens: 1_000,
            ..Default::default()
        };
        assert!(stop(&p, &run, &[], 0, true)
            .unwrap()
            .contains("1000 tokens"));
        // 0 is no limit, however much is spent
        let unlimited = Plan {
            tokens: 0,
            minutes: 999,
            rounds: 99,
            audit: AuditWhen::Off,
            ..Default::default()
        };
        assert_eq!(stop(&unlimited, &run, &[], 0, true), None);
    }

    #[test]
    fn clients_take_turns_when_one_is_named_per_route() {
        let mut p = plan_of(Mode::Pair, 2, 4);
        assert_eq!(client_for(&p, 0), "claude", "no list: the one client");
        p.clients = vec!["claude".into(), "codex".into()];
        assert_eq!(client_for(&p, 0), "claude");
        assert_eq!(client_for(&p, 1), "codex");
        assert_eq!(client_for(&p, 2), "claude", "round it goes");
    }

    #[test]
    fn out_of_rounds_is_the_end() {
        let p = plan_of(Mode::Spread, 2, 1);
        let run = Run {
            opened: 1,
            ..Default::default()
        };
        assert!(stop(&p, &run, &[], 0, true).unwrap().contains("1 routes"));
    }
}

//! What is left behind a card's key: the usage query of a model source.
//!
//! A card's query is one of the built-in kinds: a coding plan's quota, an account balance, or the plan of the
//! client's own sign-in. The card itself (its address, its key, what its query is set to) belongs to the cards'
//! own crate; what a query needs of it is passed in as a [`UsageQuery`].

use serde::{Deserialize, Serialize};

use shoal_base::app_config::AppType;

use crate::subscription::Ask;
use crate::usage_cache::UsageCache;

/// One plan or balance in a usage result.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UsageData {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[serde(rename = "planName")]
    pub plan_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub extra: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[serde(rename = "isValid")]
    pub is_valid: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[serde(rename = "invalidMessage")]
    pub invalid_message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub used: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remaining: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unit: Option<String>,
}

/// What a card's usage query found; `data` may hold several plans.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UsageResult {
    pub success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Vec<UsageData>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

pub const TEMPLATE_TYPE_TOKEN_PLAN: &str = "token_plan";
pub const TEMPLATE_TYPE_BALANCE: &str = "balance";
pub const TEMPLATE_TYPE_OFFICIAL_SUBSCRIPTION: &str = "official_subscription";

/// What a card's usage query is set to, with the address and key it asks with.
#[derive(Debug, Clone, Default)]
pub struct UsageQuery {
    /// The kind of query (the card's `usage_script.templateType`): one of the `TEMPLATE_TYPE_*`. Any other kind
    /// was a script the person wrote, which this app does not run.
    pub template_type: String,
    /// Whether the query is switched on (`usage_script.enabled`)
    pub enabled: bool,
    /// The address and key the client itself uses with this card
    pub base_url: String,
    pub api_key: String,
    /// The address and key written in the query itself (`usage_script.baseUrl`, `apiKey`); ZenMux asks with these
    pub usage_base_url: Option<String>,
    pub usage_api_key: Option<String>,
    /// Volcengine Ark signs its usage query with the account's AK/SK, a pair apart from the inference key
    pub access_key_id: Option<String>,
    pub secret_access_key: Option<String>,
    /// Names a plan its address cannot tell (`zhipu_team`), and marks ZenMux
    pub coding_plan_provider: Option<String>,
    pub team_organization_id: Option<String>,
    pub team_project_id: Option<String>,
}

/// The address and key a coding plan is asked with: the card's own, except that ZenMux prefers the pair written
/// in the query and falls back to the card's when that pair is not whole.
fn resolve_coding_plan_credentials(query: &UsageQuery) -> (String, String) {
    let native = || (query.base_url.clone(), query.api_key.clone());
    let is_zenmux = query
        .coding_plan_provider
        .as_deref()
        .map(|provider| provider.eq_ignore_ascii_case("zenmux"))
        .unwrap_or(false);

    if !is_zenmux {
        return native();
    }

    let script_base_url = query
        .usage_base_url
        .as_deref()
        .unwrap_or("")
        .trim_end_matches('/')
        .to_string();
    let script_api_key = query.usage_api_key.as_deref().unwrap_or("").to_string();

    if !script_base_url.is_empty() && !script_api_key.is_empty() {
        return (script_base_url, script_api_key);
    }

    let native = native();
    if !native.0.is_empty() && !native.1.is_empty() {
        native
    } else {
        (script_base_url, script_api_key)
    }
}

/// Asks what is left behind a card. `query` is None for a card with no usage query.
///
/// An answer (a success, or a failure that will not pass by itself: a refused key, a provider that is not known)
/// goes into `cache` and out to the page as `usage-cache-updated`, so the tray drops a figure that no longer
/// holds. A failure that may pass (network, timeout) is an `Err`, kept out of both: the page retries and goes on
/// showing the last answer.
pub async fn query_provider_usage(
    cache: &UsageCache,
    emit: &shoal_base::Emit,
    app_type: AppType,
    provider_id: &str,
    query: Option<&UsageQuery>,
    ask: Ask,
) -> Result<UsageResult, String> {
    let inner = query_provider_usage_inner(cache, emit, &app_type, query, ask).await;
    if let Ok(snapshot) = &inner {
        emit(
            "usage-cache-updated",
            serde_json::json!({
                "kind": "script",
                "appType": app_type.as_str(),
                "providerId": provider_id,
                "data": snapshot,
            }),
        );
        cache.put_script(app_type, provider_id.to_string(), snapshot.clone());
    }
    inner
}

async fn query_provider_usage_inner(
    cache: &UsageCache,
    emit: &shoal_base::Emit,
    app_type: &AppType,
    query: Option<&UsageQuery>,
    ask: Ask,
) -> Result<UsageResult, String> {
    let template_type = query.map(|q| q.template_type.as_str()).unwrap_or("");

    if let (TEMPLATE_TYPE_TOKEN_PLAN, Some(query)) = (template_type, query) {
        let (base_url, api_key) = resolve_coding_plan_credentials(query);

        let outcome = crate::coding_plan::query_coding_plan(
            &base_url,
            &api_key,
            query.access_key_id.as_deref(),
            query.secret_access_key.as_deref(),
            query.coding_plan_provider.as_deref(),
            query.team_organization_id.as_deref(),
            query.team_project_id.as_deref(),
        )
        .await
        .map_err(|e| format!("Failed to query coding plan: {e}"))?;

        // A Zhipu account paid by use has no Coding Plan: with a plan the plan shows, without one the account's
        // balance does (#8465), not a "query failed" that reads as a broken provider. The card and the tray
        // both show this answer the way they show a balance.
        let quota = match outcome {
            crate::coding_plan::CodingPlanOutcome::Quota(quota) => quota,
            crate::coding_plan::CodingPlanOutcome::ZhipuNoPlan(_) => {
                return crate::balance::query_zhipu_balance(&base_url, &api_key)
                    .await
                    .map_err(|e| format!("Failed to query balance: {e}"));
            }
        };

        if !quota.success {
            return Ok(UsageResult {
                success: false,
                data: None,
                error: quota.error,
            });
        }

        // ZenMux's tiers carry amounts in USD, which travel in `extra` as JSON
        let has_usd = quota
            .tiers
            .first()
            .map(|t| t.used_value_usd.is_some())
            .unwrap_or(false);
        let plan_label = quota
            .credential_message
            .as_deref()
            .and_then(|msg| msg.split(' ').next())
            .map(|tier| format!("ZenMux·{}", tier.to_uppercase()));
        let mut first_tier = true;

        let data: Vec<UsageData> = quota
            .tiers
            .iter()
            .map(|tier| {
                let total = 100.0;
                let used = tier.utilization;
                let remaining = total - used;
                let extra = if has_usd {
                    let mut extra_json = serde_json::json!({
                        "resetsAt": tier.resets_at,
                    });
                    if let Some(v) = tier.used_value_usd {
                        extra_json["usedValueUsd"] = serde_json::json!(v);
                    }
                    if let Some(v) = tier.max_value_usd {
                        extra_json["maxValueUsd"] = serde_json::json!(v);
                    }
                    if first_tier {
                        if let Some(ref label) = plan_label {
                            extra_json["planLabel"] = serde_json::json!(label);
                        }
                        first_tier = false;
                    }
                    Some(extra_json.to_string())
                } else {
                    tier.resets_at.clone()
                };
                UsageData {
                    plan_name: Some(tier.name.clone()),
                    remaining: Some(remaining),
                    total: Some(total),
                    used: Some(used),
                    unit: Some("%".to_string()),
                    is_valid: Some(true),
                    invalid_message: None,
                    extra,
                }
            })
            .collect();

        return Ok(UsageResult {
            success: true,
            data: if data.is_empty() { None } else { Some(data) },
            error: None,
        });
    }

    if let (TEMPLATE_TYPE_BALANCE, Some(query)) = (template_type, query) {
        return crate::balance::get_balance(&query.base_url, &query.api_key)
            .await
            .map_err(|e| format!("Failed to query balance: {e}"));
    }

    if let (TEMPLATE_TYPE_OFFICIAL_SUBSCRIPTION, Some(query)) = (template_type, query) {
        if !query.enabled {
            return Ok(UsageResult {
                success: false,
                data: None,
                error: Some("Usage query is disabled".to_string()),
            });
        }

        let quota =
            crate::subscription::get_subscription_quota(cache, emit, app_type.as_str(), ask)
                .await
                .map_err(|e| format!("Failed to query subscription quota: {e}"))?;

        if !quota.success {
            return Ok(UsageResult {
                success: false,
                data: None,
                error: quota.error.or(quota.credential_message),
            });
        }

        let data: Vec<UsageData> = quota
            .tiers
            .iter()
            .map(|tier| UsageData {
                plan_name: Some(tier.name.clone()),
                remaining: Some(100.0 - tier.utilization),
                total: Some(100.0),
                used: Some(tier.utilization),
                unit: Some("%".to_string()),
                is_valid: Some(true),
                invalid_message: None,
                extra: tier.resets_at.clone(),
            })
            .collect();

        return Ok(UsageResult {
            success: true,
            data: if data.is_empty() { None } else { Some(data) },
            error: None,
        });
    }

    // No query, or a kind this app does not run (a script the person wrote, a managed account's usage)
    Ok(UsageResult {
        success: false,
        data: None,
        error: Some("No usage query".to_string()),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    fn usage_script(
        coding_plan_provider: Option<&str>,
        base_url: Option<&str>,
        api_key: Option<&str>,
    ) -> UsageQuery {
        UsageQuery {
            template_type: TEMPLATE_TYPE_TOKEN_PLAN.to_string(),
            enabled: true,
            base_url: "https://provider.zenmux.example/v1".to_string(),
            api_key: "sk-provider".to_string(),
            usage_base_url: base_url.map(str::to_string),
            usage_api_key: api_key.map(str::to_string),
            coding_plan_provider: coding_plan_provider.map(str::to_string),
            ..UsageQuery::default()
        }
    }

    #[test]
    fn zenmux_coding_plan_uses_script_credentials_first() {
        let script = usage_script(
            Some("zenmux"),
            Some("https://script.zenmux.example/api/usage/"),
            Some("sk-script"),
        );

        let (base_url, api_key) = resolve_coding_plan_credentials(&script);

        assert_eq!(base_url, "https://script.zenmux.example/api/usage");
        assert_eq!(api_key, "sk-script");
    }

    #[test]
    fn zenmux_coding_plan_falls_back_to_provider_credentials() {
        let script = usage_script(Some("zenmux"), Some("https://script.zenmux.example"), None);

        let (base_url, api_key) = resolve_coding_plan_credentials(&script);

        assert_eq!(base_url, "https://provider.zenmux.example/v1");
        assert_eq!(api_key, "sk-provider");
    }

    #[test]
    fn another_plan_asks_with_the_cards_own_address_and_key() {
        let script = usage_script(
            Some("kimi"),
            Some("https://script.example"),
            Some("sk-script"),
        );
        assert_eq!(
            resolve_coding_plan_credentials(&script),
            (
                "https://provider.zenmux.example/v1".to_string(),
                "sk-provider".to_string()
            )
        );
    }

    /// What was emitted, by event name, in order.
    type Emitted = Arc<Mutex<Vec<(String, serde_json::Value)>>>;

    fn collecting_emit() -> (shoal_base::Emit, Emitted) {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let sink = seen.clone();
        let emit: shoal_base::Emit = Arc::new(move |name: &str, payload: serde_json::Value| {
            sink.lock().unwrap().push((name.to_string(), payload));
        });
        (emit, seen)
    }

    #[tokio::test]
    async fn a_card_with_no_built_in_query_reports_no_usage_query() {
        let cache = UsageCache::new();
        let (emit, seen) = collecting_emit();
        let script = UsageQuery {
            template_type: "custom".to_string(),
            enabled: true,
            ..UsageQuery::default()
        };
        for query in [None, Some(&script)] {
            let result = query_provider_usage(
                &cache,
                &emit,
                AppType::Claude,
                "card",
                query,
                Ask::default(),
            )
            .await
            .unwrap();
            assert!(!result.success);
            assert_eq!(result.error.as_deref(), Some("No usage query"));
        }
        // The answer is cached for the tray and told to the page under the card's id
        assert_eq!(
            cache.with_script(&AppType::Claude, "card", |r| r.success),
            Some(false)
        );
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 2);
        assert_eq!(seen[0].0, "usage-cache-updated");
        assert_eq!(
            seen[0].1,
            serde_json::json!({
                "kind": "script",
                "appType": "claude",
                "providerId": "card",
                "data": { "success": false, "error": "No usage query" }
            })
        );
    }

    #[tokio::test]
    async fn a_switched_off_plan_query_and_a_missing_key_fail_without_asking_anyone() {
        let cache = UsageCache::new();
        let (emit, _) = collecting_emit();
        let off = UsageQuery {
            template_type: TEMPLATE_TYPE_OFFICIAL_SUBSCRIPTION.to_string(),
            ..UsageQuery::default()
        };
        let result = query_provider_usage(
            &cache,
            &emit,
            AppType::Codex,
            "a",
            Some(&off),
            Ask::default(),
        )
        .await
        .unwrap();
        assert_eq!(result.error.as_deref(), Some("Usage query is disabled"));

        for template_type in [TEMPLATE_TYPE_BALANCE, TEMPLATE_TYPE_TOKEN_PLAN] {
            let no_key = UsageQuery {
                template_type: template_type.to_string(),
                enabled: true,
                base_url: "https://api.deepseek.com".to_string(),
                ..UsageQuery::default()
            };
            let result = query_provider_usage(
                &cache,
                &emit,
                AppType::Codex,
                "b",
                Some(&no_key),
                Ask::default(),
            )
            .await
            .unwrap();
            assert!(!result.success);
            assert!(result.error.is_some());
        }
    }

    #[test]
    fn a_usage_result_keeps_the_shape_the_page_reads() {
        let result = UsageResult {
            success: true,
            data: Some(vec![UsageData {
                plan_name: Some("five_hour".to_string()),
                extra: Some("2026-12-01T05:00:00Z".to_string()),
                is_valid: Some(true),
                invalid_message: None,
                total: Some(100.0),
                used: Some(25.0),
                remaining: Some(75.0),
                unit: Some("%".to_string()),
            }]),
            error: None,
        };
        assert_eq!(
            serde_json::to_value(&result).unwrap(),
            serde_json::json!({
                "success": true,
                "data": [{
                    "planName": "five_hour", "extra": "2026-12-01T05:00:00Z", "isValid": true,
                    "total": 100.0, "used": 25.0, "remaining": 75.0, "unit": "%"
                }]
            })
        );
    }
}

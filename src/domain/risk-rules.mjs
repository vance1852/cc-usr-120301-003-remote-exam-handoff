/**
 * 高风险读数规则（本地合成阈值，可按会话覆盖，不连接任何外部诊疗系统）。
 * 规则只做风险标记，不做诊断结论；标记会触发交接提醒与处置复核。
 */
export const DEFAULT_RISK_RULES = Object.freeze({
  spo2: {
    label: "血氧饱和度 (%)",
    high: { max: 92, reason: "血氧低于 92%，可能提示低氧血症" },
  },
  temperatureC: {
    label: "体温 (°C)",
    high: { min: 39, reason: "体温 ≥39°C，高热需要尽快评估" },
  },
  heartRate: {
    label: "心率 (次/分)",
    high: { min: 120, reason: "心率 ≥120，需要结合症状复核" },
  },
});

/**
 * @returns {null | { ruleId, metric, value, severity:"high", reason }}
 */
export function evaluateReading(metric, value, rules = DEFAULT_RISK_RULES) {
  const rule = rules[metric];
  if (!rule || !Number.isFinite(value)) return null;
  const high = rule.high;
  const hit =
    (high.min !== undefined && value >= high.min) || (high.max !== undefined && value <= high.max);
  if (!hit) return null;
  return {
    ruleId: `risk_${metric}`,
    metric,
    value,
    severity: "high",
    reason: high.reason,
  };
}

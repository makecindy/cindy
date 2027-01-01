import defaultPolicy from "./native-auto-review-policy-0.145.0.md?raw";
import currentPolicy from "./native-auto-review-policy-0.153.4.md?raw";
import { AUTO_REVIEW_CONTINUATION_POLICY } from "../shared/continuation-policy.js";

export function nativeAutoReviewContinuationConfig(
  userAgent: string | undefined,
  effectiveConfig: Record<string, unknown>,
): Record<string, unknown> {
  const version = /\/(0\.145\.0|0\.153\.4|0\.156\.0|0\.159\.2|0\.166\.0|0\.167\.2|0\.174\.0|0\.175\.0|0\.177\.1|0\.177\.3|0\.177\.4|0\.178\.0|0\.179\.0|0\.180\.0)(?:[ )]|$)/.exec(userAgent ?? "")?.[1];
  if (!version) return {};
  const policy = version === "0.145.0" ? defaultPolicy : currentPolicy;
  const autoReview = effectiveConfig.auto_review;
  if (
    autoReview !== undefined &&
    (typeof autoReview !== "object" ||
      autoReview === null ||
      Array.isArray(autoReview))
  )
    return {};
  if (autoReview && Object.hasOwn(autoReview, "policy")) return {};
  if (
    Object.hasOwn(effectiveConfig, "auto_review.policy") ||
    Object.hasOwn(effectiveConfig, "guardian_policy_config")
  )
    return {};
  return {
    "auto_review.policy": `${policy.trim()}\n\n## Scoped continuation of authorized work\n${AUTO_REVIEW_CONTINUATION_POLICY}`,
  };
}

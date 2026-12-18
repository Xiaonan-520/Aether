/**
 * ZCode ExtensionManifest（Extension Protocol v1）。
 *
 * 与 workbuddycn 的差异：
 *  - needsCaptcha: true（zcode 上游有条件挑战）；登录模式是两段式 oauth；
 *  - 额度契约声明 tokens 资源（coding-plan 请求额度）；
 *  - quotaResources.fields 声明 remaining/total/resetAt —— 上游缺失时
 *    扩展保持 null，Core 不伪造 0。
 */
import type { ExtensionManifest } from './types.js'
import { ZCODE_MODELS } from '../provider/zcode/catalog.js'

export const EXTENSION_VERSION = '1.0.0'

export const MANIFEST: ExtensionManifest = {
  apiVersion: '1.0',
  extension: {
    id: 'zcode',
    version: EXTENSION_VERSION,
    displayName: 'ZCode (Z.AI)',
    description: 'ZCode coding-plan (Z.AI) provider extension — Anthropic Messages upstream, manual captcha handoff',
    license: 'MIT',
  },
  runtime: {
    port: 8080,
    healthPath: '/health',
    // Operator-tunable knobs. The Manager only forwards env it finds declared
    // here, so anything an operator is expected to override (captcha mode,
    // auto-claim, poll cadence, client version) must be listed — otherwise the
    // documented switches silently never reach the container.
    env: [
      { name: 'LOG_LEVEL', required: false, default: 'info' },
      { name: 'ZCODE_CAPTCHA_WAIT_MS', required: false, default: '60000' },
      { name: 'ZCODE_CAPTCHA_MODE', required: false, default: 'auto' },
      { name: 'ZCODE_CAPTCHA_SCENE_ID', required: false },
      { name: 'ZCODE_CAPTCHA_REGION', required: false },
      { name: 'ZCODE_CAPTCHA_PREFIX', required: false },
      { name: 'ZCODE_CAPTCHA_POOL_MIN', required: false, default: '5' },
      { name: 'ZCODE_CAPTCHA_POOL_MAX', required: false, default: '20' },
      { name: 'ZCODE_CAPTCHA_SOLVE_CONCURRENCY', required: false, default: '2' },
      { name: 'ZCODE_CAPTCHA_SOLVE_TIMEOUT_MS', required: false, default: '30000' },
      { name: 'ZCODE_CAPTCHA_CPU_LIMIT_PCT', required: false, default: '70' },
      { name: 'ZCODE_APP_VERSION', required: false, default: '3.19.1' },
      { name: 'ZCODE_AUTO_CLAIM', required: false, default: '1' },
      { name: 'ZCODE_AUTO_CLAIM_PLAN_ID', required: false },
      { name: 'ZCODE_AUTO_CLAIM_POLL_MS', required: false, default: '300000' },
      { name: 'ZCODE_AUTO_CLAIM_COOLDOWN_MS', required: false, default: '600000' },
    ],
    volumes: [{ name: 'state', mountPath: '/data', purpose: 'encrypted credentials + login sessions' }],
    resources: { memory: '256Mi', cpus: '0.5' },
  },
  security: {
    permissions: {
      network: { domains: ['zcode.z.ai', 'api.z.ai', 'o.alicdn.com'] },
      filesystem: 'named-volumes-only',
      capabilities: [],
      privileged: false,
    },
  },
  providers: [
    {
      id: 'zcode',
      displayName: 'ZCode (Z.AI)',
      protocol: 'anthropic-messages',
      quotaResources: [
        {
          id: 'coding-plan',
          kind: 'tokens',
          unit: 'requests',
          displayName: 'Coding plan usage',
          fields: { remaining: true, total: true, resetAt: true },
        },
      ],
      capabilities: {
        supportsOAuth: true,
        supportsRefreshToken: false,
        supportsQuota: true,
        supportsCredits: false,
        supportsStreaming: true,
        supportsVision: false,
        supportsToolCall: true,
        supportsMultipleAccounts: true,
        needsCaptcha: true,
        loginMode: 'oauth',
        protocol: 'anthropic-messages',
      },
      fallbackModels: ZCODE_MODELS.map((m) => ({
        id: m.id,
        name: m.name,
        capabilities: { vision: false, toolCall: true, streaming: true },
      })),
      actions: [
        {
          id: 'refresh-quota',
          httpMethod: 'POST',
          title: 'Refresh quota',
          mode: 'read',
          sideEffects: 'none',
          ui: 'none',
          inputSchema: {
            type: 'object',
            properties: {
              account_id: { type: 'string', description: 'Opaque account id (optional; defaults to the first account).' },
            },
          },
        },
        {
          // 人工验证码提交通道（协议要求的 write action）。
          // 实现端点是 POST /v1/captcha；actionId 走通用 /v1/actions 分发。
          id: 'submit-captcha',
          httpMethod: 'POST',
          title: 'Submit captcha token',
          mode: 'write',
          sideEffects: 'one-shot',
          ui: 'browser',
          inputSchema: {
            type: 'object',
            required: ['verify_param'],
            properties: {
              verify_param: { type: 'string', description: 'Aliyun captcha verify param from the human-completed widget.' },
            },
          },
          outputSchema: {
            type: 'object',
            properties: { ok: { type: 'boolean' } },
          },
        },
        {
          // 手动领取试用/周末套餐（auto-claim 之外的运维入口）。
          // Claiming runs on a timer by default (ZCODE_AUTO_CLAIM); this action
          // claims once and returns the raw outcome so an operator can see why
          // a claim failed (already_claimed / captcha / quota_exhausted …).
          id: 'claim-plan',
          httpMethod: 'POST',
          title: 'Claim trial plan',
          mode: 'write',
          sideEffects: 'one-shot',
          ui: 'none',
          inputSchema: {
            type: 'object',
            properties: {
              account_id: { type: 'string', description: 'Opaque account id (optional; defaults to the first account).' },
              plan_id: { type: 'string', description: 'Campaign plan id (optional; defaults to the highest-priority claimable plan).' },
            },
          },
          outputSchema: {
            type: 'object',
            properties: {
              ok: { type: 'boolean' },
              planId: { type: 'string' },
              failureKind: { type: 'string' },
              code: { type: 'string' },
              message: { type: 'string' },
            },
          },
        },
        {
          // 只读：把 auto-claim 的当前状态与最近一次结果暴露给 Core/Console。
          // Claiming happens inside the extension on its own timer, so Core has
          // no visibility otherwise; this action closes that gap without
          // pretending the attempt was a Core-scheduled credit claim.
          id: 'claim-status',
          httpMethod: 'POST',
          title: 'Claim status',
          mode: 'read',
          sideEffects: 'none',
          ui: 'none',
          inputSchema: {
            type: 'object',
            properties: {
              account_id: { type: 'string', description: 'Opaque account id (optional; all accounts when omitted).' },
            },
          },
          outputSchema: {
            type: 'object',
            properties: {
              enabled: { type: 'boolean' },
              accounts: { type: 'array' },
            },
          },
        },
      ],
    },
  ],
}

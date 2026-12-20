/**
 * Synth test harness (ADR-041 guardrail).
 *
 * Synthesizes a KukanStage the way the CLI does (cdk.json feature flags included)
 * but with AWS context lookups pre-seeded so tests never touch the network.
 * Normalized-template snapshots are the drift guard that lets the multi-site
 * refactor prove it leaves single-site environments byte-identical.
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import * as cdk from 'aws-cdk-lib'
import { Match, Template } from 'aws-cdk-lib/assertions'
import { KukanStage } from '../../stacks/kukan-stage.js'
import type { EnvironmentConfig } from '../../config.js'

// Asset paths in the constructs (e.g. DockerImageAsset `directory: '../'`) are
// relative to the CDK CLI's working directory, `infra/` — match it here.
process.chdir(fileURLToPath(new URL('../../..', import.meta.url)))

export const TEST_ACCOUNT = '123456789012'
export const TEST_REGION = 'ap-northeast-1'

const cdkJson = JSON.parse(readFileSync(new URL('../../../cdk.json', import.meta.url), 'utf8')) as {
  context?: Record<string, unknown>
}

// Pre-seeded lookups (network.ts AZ + CloudFront prefix-list). The key format follows
// the installed aws-cdk-lib; on a format mismatch CDK falls back to its deterministic
// dummy values, so tests stay offline either way.
const LOOKUP_CONTEXT: Record<string, unknown> = {
  [`availability-zones:account=${TEST_ACCOUNT}:region=${TEST_REGION}`]: [
    `${TEST_REGION}a`,
    `${TEST_REGION}c`,
  ],
  [`cc-api-provider:account=${TEST_ACCOUNT}:expectedMatchCount=exactly-one:propertiesToReturn.0=PrefixListId:propertyMatch.PrefixListName=com.amazonaws.global.cloudfront.origin-facing:region=${TEST_REGION}:typeName=AWS$:$:EC2$:$:PrefixList`]:
    [{ PrefixListId: 'pl-00000000000000000' }],
}

/** An App carrying the CLI's feature flags and the pre-seeded lookups. */
export function testApp(extraContext: Record<string, unknown> = {}): cdk.App {
  return new cdk.App({
    context: {
      ...cdkJson.context,
      ...LOOKUP_CONTEXT,
      // Skip copying the Docker build contexts (~80 MB × 2 images) into a temp
      // outdir per synth — asset hashes and templates are identical without it
      'aws:cdk:disable-asset-staging': true,
      ...extraContext,
    },
  })
}

/**
 * An environment definition as the tests write it: `postgresVersion`, required of
 * a real one, defaults to the 16 the snapshots were taken on.
 */
export type TestEnvironment = Omit<EnvironmentConfig, 'account' | 'postgresVersion'> &
  Partial<Pick<EnvironmentConfig, 'postgresVersion'>>

/** Synthesize a stage named `Dev` for the given environment definition (and `-c` context). */
export function synthStage(
  config: TestEnvironment,
  context: Record<string, unknown> = {}
): KukanStage {
  return new KukanStage(testApp(context), 'Dev', {
    config: { account: TEST_ACCOUNT, postgresVersion: '16', ...config },
  })
}

/** The values tag `key` takes across the resources of `template` that carry tags. */
export function tagValues(template: Template, key: string): Set<string | undefined> {
  const values = new Set<string | undefined>()
  for (const resource of Object.values(template.toJSON().Resources ?? {})) {
    const tags = (resource as { Properties?: { Tags?: unknown } }).Properties?.Tags
    if (!tags) continue
    values.add(
      Array.isArray(tags)
        ? (tags as { Key: string; Value: string }[]).find((t) => t.Key === key)?.Value
        : (tags as Record<string, string>)[key]
    )
  }
  return values
}

/** The Bedrock application inference profiles of `template`: logical id, name, model. */
export function bedrockProfiles(template: Template): { id: string; name: string; model: string }[] {
  type Props = { InferenceProfileName: string; Description: string }
  return Object.entries(template.findResources('AWS::Bedrock::ApplicationInferenceProfile')).map(
    ([id, r]) => {
      const p = (r as { Properties: Props }).Properties
      return { id, name: p.InferenceProfileName, model: p.Description }
    }
  )
}

/** Container env of each service in the stack, keyed by container name. */
export function containerEnvs(template: Template): Record<string, Record<string, unknown>> {
  return Object.fromEntries(
    Object.values(template.findResources('AWS::ECS::TaskDefinition')).flatMap((def) => {
      const props = def.Properties as {
        ContainerDefinitions: { Name: string; Environment?: { Name: string; Value: unknown }[] }[]
      }
      return props.ContainerDefinitions.map((container) => [
        container.Name,
        Object.fromEntries((container.Environment ?? []).map((e) => [e.Name, e.Value])),
      ])
    })
  )
}

/** The one response headers policy (ADR-071): its logical id and its Strict-Transport-Security. */
export function securityHeadersPolicy(template: Template): {
  id: string
  hsts: Record<string, unknown>
} {
  const policies = Object.entries(template.findResources('AWS::CloudFront::ResponseHeadersPolicy'))
  if (policies.length !== 1) throw new Error(`${policies.length} response headers policies`)
  const [id, resource] = policies[0]
  const props = resource.Properties as {
    ResponseHeadersPolicyConfig: {
      SecurityHeadersConfig: { StrictTransportSecurity: Record<string, unknown> }
    }
  }
  return {
    id,
    hsts: props.ResponseHeadersPolicyConfig.SecurityHeadersConfig.StrictTransportSecurity,
  }
}

/** The Strict-Transport-Security of the one response headers policy (ADR-071). */
export function hsts(template: Template): Record<string, unknown> {
  return securityHeadersPolicy(template).hsts
}

/** A stack inside the stage ('KukanStack' / 'KukanGlobalStack'). */
export function stackOf(stage: cdk.Stage, id: string): cdk.Stack {
  return stage.node.findChild(id) as cdk.Stack
}

/** Template of a stack inside the stage. */
export function stackTemplate(stage: cdk.Stage, id: string): Template {
  return Template.fromStack(stackOf(stage, id))
}

/** A distribution's `Logging.Bucket` when it logs to the site's access log bucket. */
export const CDN_LOG_BUCKET = {
  'Fn::GetAtt': [Match.stringLikeRegexp('^CDNAccessLogBucket'), 'RegionalDomainName'],
}

/** Task-role policies holding the ECS Exec channel grants CDK adds with exec on. */
export function execChannelGrants(template: Template): unknown[] {
  return Object.values(template.findResources('AWS::IAM::Policy')).filter((policy) =>
    JSON.stringify(policy).includes('ssmmessages:CreateControlChannel')
  )
}

/** A site's OpenSearch role as the security custom resource writes it (ADR-069). */
export interface SearchSiteRole {
  name: string
  indexPatterns: string[]
  /** Backend role ARNs, partition token flattened to `aws`. */
  backendRoles: string[]
}

/** The site roles the domain's security custom resource writes. */
export function searchSiteRoles(template: Template): SearchSiteRole[] {
  const resources = Object.values(template.findResources('Custom::KukanSearchSiteRoles'))
  if (resources.length !== 1)
    throw new Error(`Expected one site-roles resource, ${resources.length}`)
  const flat = (value: unknown): string =>
    typeof value === 'string'
      ? value
      : (value as { 'Fn::Join': [string, unknown[]] })['Fn::Join'][1]
          .map((part) => (typeof part === 'string' ? part : 'aws'))
          .join('')
  const { Roles } = (
    resources[0] as {
      Properties: {
        Roles: {
          Name: string
          Permissions: { index_permissions: { index_patterns: string[] }[] }
          BackendRoles: unknown[]
        }[]
      }
    }
  ).Properties
  return Roles.map((role) => ({
    name: role.Name,
    indexPatterns: role.Permissions.index_permissions.flatMap((p) => p.index_patterns),
    backendRoles: role.BackendRoles.map(flat),
  }))
}

/** Physical names of the task roles of the template's task definitions. */
export function taskRoleNames(template: Template): string[] {
  const roles = template.findResources('AWS::IAM::Role')
  return Object.values(template.findResources('AWS::ECS::TaskDefinition')).map((def) => {
    const ref = (def as { Properties: { TaskRoleArn: { 'Fn::GetAtt': [string, string] } } })
      .Properties.TaskRoleArn['Fn::GetAtt'][0]
    return (roles[ref] as { Properties: { RoleName: string } }).Properties.RoleName
  })
}

/** Replace 64-hex asset hashes so app-source changes don't churn infra snapshots. */
export function normalize(template: Template): unknown {
  return JSON.parse(
    JSON.stringify(template.toJSON())
      .replace(/[0-9a-f]{64}/g, 'ASSET_HASH')
      // A site database's per-synth value (site-database.ts)
      .replace(/"DeployNonce":"[^"]*"/g, '"DeployNonce":"DEPLOY_NONCE"')
  )
}

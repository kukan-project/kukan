/**
 * Golden synth snapshots for the single-site (all-in-one KukanStack) shape.
 *
 * These snapshots pin the synthesized template of every representative
 * configuration. The ADR-041 multi-site refactor must keep them byte-identical
 * (asset hashes normalized) — a diff here means an existing environment would
 * see a CloudFormation change. Review procedure for legitimate churn
 * (aws-cdk-lib upgrades): run `vitest -u --project infra` and eyeball the diff.
 */

import { readFileSync } from 'node:fs'
import { describe, it, expect } from 'vitest'
import { Annotations, Match, type Template } from 'aws-cdk-lib/assertions'
import * as cxapi from 'aws-cdk-lib/cx-api'
import {
  bedrockProfiles,
  CDN_LOG_BUCKET,
  containerEnvs,
  execChannelGrants,
  normalize,
  searchSiteRoles,
  securityHeadersPolicy,
  stackOf,
  stackTemplate,
  synthStage,
  tagValues,
  taskRoleNames,
  testApp,
  TEST_ACCOUNT,
} from './helpers/synth.js'
import { validateEcrImageRetention, validateEnvironmentNames } from '../config.js'
import { taskRoleName } from '../naming.js'
import { KukanStage } from '../stacks/kukan-stage.js'
import { supportsLegacyCdnLogging } from '../constructs/access-log.js'
import { POSTGRES_TLS_ENVIRONMENT } from '../constructs/database.js'

describe('minimal dev (small / rds / no OpenSearch / no AI)', () => {
  const stage = synthStage({
    scale: 'small',
    dbEngine: 'rds',
    enableOpenSearch: false,
    bedrock: false,
  })
  const template = stackTemplate(stage, 'KukanStack')

  it('matches the golden template', () => {
    expect(normalize(template)).toMatchSnapshot()
  })

  it('keeps env-prefixed physical names', () => {
    template.hasResourceProperties('AWS::ServiceDiscovery::PrivateDnsNamespace', {
      Name: 'kukan-dev.internal',
    })
    template.hasResourceProperties('AWS::ServiceDiscovery::Service', { Name: 'kukan-dev-worker' })
    template.hasResourceProperties('AWS::ECS::Cluster', { ClusterName: 'kukan-dev' })
    template.hasResourceProperties('AWS::ECS::Service', { ServiceName: 'kukan-dev-web' })
    template.hasResourceProperties('AWS::ECS::Service', { ServiceName: 'kukan-dev-worker' })
    template.hasResourceProperties('AWS::RDS::DBInstance', { DBInstanceIdentifier: 'kukan-dev' })
  })

  it('wakes the worker by its name in the namespace, with no queue beside it (ADR-058)', () => {
    template.resourceCountIs('AWS::SQS::Queue', 0)
    // The worker signals its own tasks as well as the web does
    for (const container of ['Web', 'Worker']) {
      expectContainerEnv(template, container, {
        WORKER_WAKE_URL: 'http://kukan-dev-worker.kukan-dev.internal:8080/wake',
      })
    }
    template.hasResourceProperties('AWS::EC2::SecurityGroupIngress', {
      FromPort: 8080,
      ToPort: 8080,
      Description: 'Web wake',
    })
  })

  it('puts the retention rule on the bootstrap container-assets repository', () => {
    // The SDK call payload is an Fn::Join because the repository name is a token.
    template.hasResourceProperties('Custom::KukanEcrAssetRetention', {
      Update: {
        'Fn::Join': [
          '',
          Match.arrayWith([
            {
              'Fn::Sub': [
                'cdk-${Qualifier}-container-assets-${AWS::AccountId}-${AWS::Region}',
                { Qualifier: 'hnb659fds' },
              ],
            },
            Match.stringLikeRegexp('countNumber.*:100.*ecr-asset-retention:100:bootstrap-'),
            { Ref: 'BootstrapVersion' },
          ]),
        ],
      },
    })
  })

  it("keys the HTML cache on the router's headers, so a page and its router payload are never one entry", () => {
    template.hasResourceProperties('AWS::CloudFront::CachePolicy', {
      CachePolicyConfig: Match.objectLike({
        Name: Match.stringLikeRegexp('-html$'),
        ParametersInCacheKeyAndForwardedToOrigin: Match.objectLike({
          HeadersConfig: {
            HeaderBehavior: 'whitelist',
            Headers: Match.arrayWith([
              'RSC',
              'Next-Router-Prefetch',
              'Next-Router-Segment-Prefetch',
              'Next-Router-State-Tree',
              'Next-Url',
            ]),
          },
        }),
      }),
    })
  })

  it('caches the sitemap and robots.txt for an hour, keyed on nothing the viewer sends', () => {
    template.hasResourceProperties('AWS::CloudFront::CachePolicy', {
      CachePolicyConfig: Match.objectLike({
        Name: Match.stringLikeRegexp('-crawl$'),
        DefaultTTL: 3600,
        MinTTL: 3600,
        MaxTTL: 3600,
        ParametersInCacheKeyAndForwardedToOrigin: {
          CookiesConfig: { CookieBehavior: 'none' },
          HeadersConfig: { HeaderBehavior: 'none' },
          QueryStringsConfig: { QueryStringBehavior: 'none' },
          EnableAcceptEncodingGzip: true,
          EnableAcceptEncodingBrotli: true,
        },
      }),
    })
    const [policyId] = Object.keys(
      template.findResources('AWS::CloudFront::CachePolicy', {
        Properties: { CachePolicyConfig: { Name: Match.stringLikeRegexp('-crawl$') } },
      })
    )
    const behaviors = Object.values(template.findResources('AWS::CloudFront::Distribution'))[0]
      .Properties.DistributionConfig.CacheBehaviors as {
      PathPattern: string
      CachePolicyId: { Ref: string }
      OriginRequestPolicyId?: unknown
    }[]
    for (const path of ['/robots.txt', '/sitemap*']) {
      const behavior = behaviors.find((b) => b.PathPattern === path)
      expect(behavior?.CachePolicyId).toEqual({ Ref: policyId })
      // No origin request policy: no cookie reaches the origin
      expect(behavior?.OriginRequestPolicyId).toBeUndefined()
    }
  })

  it('sends HSTS from the edge on every behavior, this host only (ADR-071)', () => {
    const { id: policyId, hsts } = securityHeadersPolicy(template)
    expect(hsts).toEqual({
      AccessControlMaxAgeSec: 31536000,
      IncludeSubdomains: false,
      Preload: false,
      Override: true,
    })
    const distribution = Object.values(template.findResources('AWS::CloudFront::Distribution'))[0]
      .Properties.DistributionConfig as {
      DefaultCacheBehavior: { ResponseHeadersPolicyId?: unknown }
      CacheBehaviors: { PathPattern: string; ResponseHeadersPolicyId?: unknown }[]
    }
    expect(distribution.DefaultCacheBehavior.ResponseHeadersPolicyId).toEqual({ Ref: policyId })
    for (const behavior of distribution.CacheBehaviors) {
      expect(behavior.ResponseHeadersPolicyId, behavior.PathPattern).toEqual({ Ref: policyId })
    }
    expect(containerEnvs(template).Web).not.toHaveProperty('CSP_MODE')
  })

  it('logs to the site log bucket without cookies, expiring after 90 days by default', () => {
    template.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: Match.objectLike({
        Logging: { Bucket: CDN_LOG_BUCKET, IncludeCookies: false },
      }),
    })
    expectLogExpiration(template, 90)
  })

  it('makes the logs queryable from Athena without a pasted DDL', () => {
    template.hasResourceProperties('AWS::Glue::Database', {
      DatabaseInput: { Name: 'kukan_dev_logs' },
    })
    template.hasResourceProperties('AWS::Glue::Table', {
      DatabaseName: 'kukan_dev_logs',
      TableInput: Match.objectLike({
        Name: 'cloudfront',
        StorageDescriptor: Match.objectLike({
          Location: {
            'Fn::Join': [
              '',
              ['s3://', { Ref: Match.stringLikeRegexp('^CDNAccessLogBucket') }, '/'],
            ],
          },
        }),
      }),
    })
    template.hasResourceProperties('AWS::Athena::WorkGroup', {
      Name: 'kukan-dev-logs',
      WorkGroupConfiguration: Match.objectLike({
        ManagedQueryResultsConfiguration: { Enabled: true },
      }),
    })
  })
})

describe('typical (medium / aurora / OpenSearch / bedrock defaults)', () => {
  const stage = synthStage({ scale: 'medium' })
  const template = stackTemplate(stage, 'KukanStack')

  it('matches the golden template', () => {
    expect(normalize(template)).toMatchSnapshot()
  })

  it('scales the worker on the waiting jobs it reports (ADR-058 §4)', () => {
    expectContainerEnv(template, 'Worker', { WORKER_METRIC_SITE: 'kukan-dev' })
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      Namespace: 'KUKAN/Worker',
      MetricName: 'JobsWaiting',
      Dimensions: [{ Name: 'Site', Value: 'kukan-dev' }],
      Statistic: 'Maximum',
    })
  })

  it('admits signed requests only, from the task roles it grants', () => {
    // The policy reaches the domain as a JSON string inside the custom resource
    const policy = JSON.stringify(template.findResources('Custom::OpenSearchAccessPolicy'))
    expect(policy).toContain(':root')
    expect(policy.replaceAll('\\', '')).not.toContain('"AWS":"*"')
    expect(searchGrants(template)).toHaveLength(2)
    expectContainerEnv(template, 'Web', { OPENSEARCH_AWS_REGION: { Ref: 'AWS::Region' } })
    expectContainerEnv(template, 'Worker', { OPENSEARCH_AWS_REGION: { Ref: 'AWS::Region' } })
  })

  it('tags every resource with its environment, and as shared: the environment is its site', () => {
    expect(tagValues(template, 'kukan:env')).toEqual(new Set(['dev']))
    expect(tagValues(template, 'kukan:site')).toEqual(new Set(['_shared']))
  })

  it('carries the tags on to the tasks, which Fargate bills', () => {
    template.allResourcesProperties('AWS::ECS::Service', { PropagateTags: 'SERVICE' })
  })

  describe('Bedrock application inference profiles', () => {
    const profiles = bedrockProfiles(template)

    it('makes one per model, as the AI component', () => {
      expect(profiles.map((p) => p.model).sort()).toEqual([
        'cohere.embed-v4:0',
        'jp.anthropic.claude-haiku-5-5',
      ])
      for (const { name } of profiles) expect(name).toMatch(/^kukan-dev-ai-[0-9a-f]{8}$/)
      template.allResourcesProperties('AWS::Bedrock::ApplicationInferenceProfile', {
        Tags: Match.arrayWith([{ Key: 'kukan:component', Value: 'ai' }]),
      })
    })

    it('hands both services the whole map', () => {
      for (const env of Object.values(containerEnvs(template))) {
        const map = JSON.stringify(env.BEDROCK_INFERENCE_PROFILES)
        for (const { id, model } of profiles) {
          expect(map).toContain(model)
          expect(map).toContain(id)
        }
      }
    })

    it('lets each task role call through the profiles of the models it may call', () => {
      const granted = (service: string) =>
        Object.values(template.findResources('AWS::IAM::Policy'))
          .filter((p) =>
            JSON.stringify((p as { Properties: { Roles: unknown } }).Properties.Roles).includes(
              service
            )
          )
          .flatMap(
            (p) =>
              (p as { Properties: { PolicyDocument: { Statement: Record<string, unknown>[] } } })
                .Properties.PolicyDocument.Statement
          )
          .filter((st) => st.Action === 'bedrock:InvokeModel' && !st.Condition)
          .map((st) => JSON.stringify(st.Resource))
          .join()
      const idOf = (model: string) => profiles.find((p) => p.model === model)!.id
      expect(granted('WebService')).toContain(idOf('cohere.embed-v4:0'))
      expect(granted('WebService')).toContain(idOf('jp.anthropic.claude-haiku-5-5'))
      // No abstracts here, so the worker generates no text
      expect(granted('WorkerService')).toContain(idOf('cohere.embed-v4:0'))
      expect(granted('WorkerService')).not.toContain(idOf('jp.anthropic.claude-haiku-5-5'))
    })
  })

  it('keeps env-prefixed physical names', () => {
    template.hasResourceProperties('AWS::RDS::DBCluster', { DBClusterIdentifier: 'kukan-dev' })
    template.hasResourceProperties('AWS::OpenSearchService::Domain', {
      DomainName: 'kukan-dev-search',
    })
  })

  describe('fine-grained access control (ADR-069)', () => {
    const adminRoleId = Object.entries(template.findResources('AWS::IAM::Role')).find(
      ([, role]) =>
        (role as { Properties: { RoleName?: string } }).Properties.RoleName ===
        'kukan-dev-search-admin'
    )?.[0]

    it('turns it on with the admin role as master and no internal users', () => {
      expect(adminRoleId).toBeDefined()
      template.hasResourceProperties('AWS::OpenSearchService::Domain', {
        AdvancedSecurityOptions: {
          Enabled: true,
          InternalUserDatabaseEnabled: false,
          MasterUserOptions: { MasterUserARN: { 'Fn::GetAtt': [adminRoleId, 'Arn'] } },
        },
      })
      // Signed requests from the account stay the domain policy's whole rule
      const policy = JSON.stringify(template.findResources('Custom::OpenSearchAccessPolicy'))
      expect(policy).toContain(':root')
    })

    it('gives the one site a role on the default index prefix, mapped to its web and worker roles', () => {
      expect(searchSiteRoles(template)).toEqual([
        {
          name: 'kukan-dev',
          indexPatterns: ['kukan-search*'],
          backendRoles: [
            `arn:aws:iam::${TEST_ACCOUNT}:role/kukan-dev-web-task`,
            `arn:aws:iam::${TEST_ACCOUNT}:role/kukan-dev-web-fn-exec`,
            `arn:aws:iam::${TEST_ACCOUNT}:role/kukan-dev-worker-task`,
          ],
        },
      ])
      expect(taskRoleNames(template).sort()).toEqual([
        'kukan-dev-web-task',
        'kukan-dev-worker-task',
      ])
    })

    it('runs the master role as the security handler only', () => {
      const users = Object.entries(template.findResources('AWS::Lambda::Function')).filter(
        ([, fn]) =>
          JSON.stringify((fn as { Properties: { Role: unknown } }).Properties.Role).includes(
            adminRoleId!
          )
      )
      expect(users).toHaveLength(1)
      expect(users[0][0]).toMatch(/^SearchSecurityHandler/)
      expect(JSON.stringify(template.findResources('AWS::ECS::TaskDefinition'))).not.toContain(
        adminRoleId!
      )
      // In the VPC, let into the domain's SG on 443
      template.hasResourceProperties('AWS::Lambda::Function', {
        Role: { 'Fn::GetAtt': [adminRoleId, 'Arn'] },
        VpcConfig: Match.objectLike({ SubnetIds: Match.anyValue() }),
      })
      template.hasResourceProperties('AWS::EC2::SecurityGroupIngress', {
        FromPort: 443,
        Description: 'Security role handler',
      })
    })

    it("lets the master role read the domain as well as write the handler's roles", () => {
      const statements = Object.values(template.findResources('AWS::IAM::Policy'))
        .filter((p) =>
          JSON.stringify((p as { Properties: { Roles: unknown } }).Properties.Roles).includes(
            adminRoleId!
          )
        )
        .flatMap(
          (p) =>
            (p as { Properties: { PolicyDocument: { Statement: { Action: unknown }[] } } })
              .Properties.PolicyDocument.Statement
        )
        .filter((st) => JSON.stringify(st.Action).includes('es:'))
      // GET for an operator checking the domain by hand (the deploy spec's steps)
      expect(statements.map((st) => st.Action)).toEqual([
        ['es:ESHttpGet', 'es:ESHttpPut', 'es:ESHttpDelete'],
      ])
    })

    it('writes the roles after every update of the domain', () => {
      const [siteRoles] = Object.values(template.findResources('Custom::KukanSearchSiteRoles'))
      const dependsOn = (siteRoles as { DependsOn: string[] }).DependsOn
      expect(dependsOn.some((id) => id.startsWith('SearchDomain') && !id.includes('Policy'))).toBe(
        true
      )
      expect(dependsOn.some((id) => id.startsWith('SearchDomainAccessPolicy'))).toBe(true)
    })
  })
})

describe('Bedrock in another region', () => {
  const template = stackTemplate(
    synthStage({ scale: 'small', bedrock: { region: 'us-east-1' } }),
    'KukanStack'
  )

  it('makes no profiles, as one only answers in its own region', () => {
    expect(bedrockProfiles(template)).toEqual([])
    expect(containerEnvs(template).Web.BEDROCK_INFERENCE_PROFILES).toBeUndefined()
  })
})

describe('Bedrock profile names', () => {
  it('collapse the hyphens an environment name may double, which a profile name may not hold', () => {
    const stage = new KukanStage(testApp(), 'Dev--East', {
      config: {
        postgresVersion: '16',
        account: TEST_ACCOUNT,
        scale: 'small',
        enableOpenSearch: false,
      },
    })
    const names = bedrockProfiles(stackTemplate(stage, 'KukanStack')).map((p) => p.name)
    expect(names).toHaveLength(2)
    for (const name of names) expect(name).toMatch(/^kukan-dev-east-ai-[0-9a-f]{8}$/)
  })
})

describe('task role names', () => {
  it('names the task roles even without OpenSearch, and writes no search roles', () => {
    const template = stackTemplate(
      synthStage({ scale: 'small', dbEngine: 'rds', enableOpenSearch: false, bedrock: false }),
      'KukanStack'
    )
    expect(taskRoleNames(template).sort()).toEqual(['kukan-dev-web-task', 'kukan-dev-worker-task'])
    expect(template.findResources('Custom::KukanSearchSiteRoles')).toEqual({})
  })

  it('rejects a name longer than IAM allows', () => {
    // The longest site name (16) under a 29-character environment fits exactly
    expect(taskRoleName(`kukan-${'e'.repeat(29)}-${'s'.repeat(16)}`, 'worker')).toHaveLength(64)
    expect(() => taskRoleName(`kukan-${'e'.repeat(30)}-${'s'.repeat(16)}`, 'worker')).toThrow(
      /longer than IAM allows/
    )
  })
})

describe('full (large / domain with supplied ARNs / GA4 / AWS Backup)', () => {
  const stage = synthStage({
    scale: 'large',
    domainName: 'data.example.jp',
    hostedZoneId: 'Z0000000000000000000',
    hostedZoneName: 'example.jp',
    certificateArn: `arn:aws:acm:us-east-1:123456789012:certificate/00000000-0000-0000-0000-000000000000`,
    webAclArn: `arn:aws:wafv2:us-east-1:123456789012:global/webacl/kukan/00000000-0000-0000-0000-000000000000`,
    enableGa4DataApi: true,
    nameSiteInUserAgent: true,
  })

  it('matches the golden template', () => {
    expect(normalize(stackTemplate(stage, 'KukanStack'))).toMatchSnapshot()
  })

  it('does not create the global stack when ARNs are supplied', () => {
    expect(stage.node.tryFindChild('KukanGlobalStack')).toBeUndefined()
  })
})

describe('edge-gated (basic auth + IP allowlist, WAF auto-off)', () => {
  const stage = synthStage({
    scale: 'small',
    allowedIpRanges: ['203.0.113.0/24'],
    basicAuth: { username: 'preview', password: 'preview-pass' },
  })

  it('matches the golden template', () => {
    expect(normalize(stackTemplate(stage, 'KukanStack'))).toMatchSnapshot()
  })
})

describe('IPv6 in DNS (AAAA beside the A)', () => {
  const domain = {
    scale: 'small',
    domainName: 'data.example.jp',
    hostedZoneId: 'Z0000000000000000000',
    hostedZoneName: 'example.jp',
  } as const
  const recordTypes = (
    overrides: Parameters<typeof synthStage>[0],
    context?: Record<string, unknown>
  ) =>
    Object.values(
      stackTemplate(synthStage(overrides, context), 'KukanStack').findResources(
        'AWS::Route53::RecordSet'
      )
    )
      .map((r) => r.Properties.Type)
      .sort()

  it('resolves an open site over both', () => {
    expect(recordTypes(domain)).toEqual(['A', 'AAAA'])
  })

  it('keeps a site behind an IP allowlist on IPv4, an IPv6 prefix in it or not', () => {
    expect(recordTypes({ ...domain, allowedIpRanges: ['203.0.113.0/24'] })).toEqual(['A'])
    expect(
      recordTypes({ ...domain, allowedIpRanges: ['203.0.113.0/24', '2001:db8::/32'] })
    ).toEqual(['A'])
  })

  it('resolves a site behind an IP allowlist over IPv6 when asked', () => {
    expect(
      recordTypes({
        ...domain,
        allowedIpRanges: ['203.0.113.0/24', '2001:db8::/32'],
        enableIpv6Dns: true,
      })
    ).toEqual(['A', 'AAAA'])
  })

  it('leaves an open site on IPv4 when asked', () => {
    expect(recordTypes({ ...domain, enableIpv6Dns: false })).toEqual(['A'])
  })

  it('reads -c enableIpv6Dns=false as off, not as a truthy string', () => {
    expect(recordTypes(domain, { enableIpv6Dns: 'false' })).toEqual(['A'])
    expect(
      recordTypes({ ...domain, allowedIpRanges: ['203.0.113.0/24'] }, { enableIpv6Dns: 'true' })
    ).toEqual(['A', 'AAAA'])
  })

  it('refuses a -c flag that is neither true nor false', () => {
    expect(() => synthStage(domain, { enableIpv6Dns: 'no' })).toThrow(
      /-c enableIpv6Dns must be true or false/
    )
  })
})

describe('self-created global stack (domain without certificateArn)', () => {
  const stage = synthStage({
    scale: 'small',
    domainName: 'data.example.jp',
    hostedZoneId: 'Z0000000000000000000',
    hostedZoneName: 'example.jp',
  })

  it('matches the golden main template', () => {
    expect(normalize(stackTemplate(stage, 'KukanStack'))).toMatchSnapshot()
  })

  it('tags the global stack as shared', () => {
    const global = stackTemplate(stage, 'KukanGlobalStack')
    expect(tagValues(global, 'kukan:env')).toEqual(new Set(['dev']))
    expect(tagValues(global, 'kukan:site')).toEqual(new Set(['_shared']))
  })

  it('matches the golden global template', () => {
    expect(normalize(stackTemplate(stage, 'KukanGlobalStack'))).toMatchSnapshot()
  })

  it('exports the created ARNs as outputs for pipeline-mode pasting', () => {
    const template = stackTemplate(stage, 'KukanGlobalStack')
    template.hasOutput('CertificateArn', {})
    template.hasOutput('WebAclArn', {})
  })

  it('retains cert/WAF so an external-ARN switchover never deletes in-use resources', () => {
    const template = stackTemplate(stage, 'KukanGlobalStack')
    // Metadata forces the DeletionPolicy change to be a recognized update
    // (CloudFormation skips DeletionPolicy/Outputs-only diffs) so upgrading an
    // existing stack actually persists RETAIN
    template.hasResource('AWS::CertificateManager::Certificate', {
      DeletionPolicy: 'Retain',
      Metadata: { 'kukan:retain': Match.anyValue() },
    })
    template.hasResource('AWS::WAFv2::WebACL', {
      DeletionPolicy: 'Retain',
      Metadata: { 'kukan:retain': Match.anyValue() },
    })
  })
})

describe('half-supplied edge ARNs (create only the missing side)', () => {
  const CERT_ARN =
    'arn:aws:acm:us-east-1:123456789012:certificate/00000000-0000-0000-0000-000000000000'
  const WAF_ARN =
    'arn:aws:wafv2:us-east-1:123456789012:global/webacl/kukan/00000000-0000-0000-0000-000000000000'
  const domain = {
    domainName: 'data.example.jp',
    hostedZoneId: 'Z0000000000000000000',
    hostedZoneName: 'example.jp',
  }

  it('cert supplied → only the WAF is created', () => {
    const template = stackTemplate(
      synthStage({ ...domain, certificateArn: CERT_ARN }),
      'KukanGlobalStack'
    )
    template.resourceCountIs('AWS::CertificateManager::Certificate', 0)
    template.resourceCountIs('AWS::WAFv2::WebACL', 1)
  })

  it('WAF supplied → only the certificate is created', () => {
    const template = stackTemplate(
      synthStage({ ...domain, webAclArn: WAF_ARN }),
      'KukanGlobalStack'
    )
    template.resourceCountIs('AWS::CertificateManager::Certificate', 1)
    template.resourceCountIs('AWS::WAFv2::WebACL', 0)
  })
})

describe('blank edge ARNs', () => {
  it('rejects a blank certificateArn at synth', () => {
    expect(() => synthStage({ domainName: 'data.example.jp', certificateArn: '' })).toThrow(
      /blank certificateArn/
    )
  })
})

describe('environment names', () => {
  const ACCOUNT = { account: '123456789012', postgresVersion: '16' } as const

  it('rejects two that would share a construct id, whatever their accounts', () => {
    // Both would be the Stage `Dev` and the pipeline `PipelineDev`
    expect(() =>
      validateEnvironmentNames({
        dev: ACCOUNT,
        Dev: { postgresVersion: '16', account: '210987654321' },
      })
    ).toThrow(/"dev" and "Dev" would share the construct id "Dev"/)
  })

  it('rejects two that would create the same IAM role in one account', () => {
    // A single-site environment named like another's site, in another region
    expect(() =>
      validateEnvironmentNames({
        dev: { ...ACCOUNT, sites: [{ name: 'citya' }] },
        'dev-citya': { ...ACCOUNT, region: 'us-west-2' },
      })
    ).toThrow(/"kukan-dev-citya-web-task"/)
  })

  it('allows the same role names in another account, and distinct names in one', () => {
    expect(() =>
      validateEnvironmentNames({
        dev: { ...ACCOUNT, sites: [{ name: 'citya' }] },
        'dev-citya': { postgresVersion: '16', account: '210987654321' },
      })
    ).not.toThrow()
    expect(() => validateEnvironmentNames({ dev: ACCOUNT, prd: ACCOUNT })).not.toThrow()
  })

  it('refuses a name the OpenSearch security API would refuse as a role', () => {
    expect(() => validateEnvironmentNames({ dev_1: ACCOUNT })).toThrow(/"dev_1" must start/)
  })
})

describe('ecrImageRetention', () => {
  it('rejects a non-positive count at synth', () => {
    expect(() => synthStage({ ecrImageRetention: 0 })).toThrow(/ecrImageRetention must be/)
  })

  it('rejects environments that share a bootstrap repository but disagree on the count', () => {
    expect(() =>
      validateEcrImageRetention({
        dev: { postgresVersion: '16', account: '123456789012', ecrImageRetention: 100 },
        prd: { postgresVersion: '16', account: '123456789012', ecrImageRetention: 300 },
      })
    ).toThrow(/differs between "dev" \(100\) and "prd" \(300\)/)
  })

  it('allows different counts in different regions or accounts', () => {
    expect(() =>
      validateEcrImageRetention({
        dev: { postgresVersion: '16', account: '123456789012', ecrImageRetention: 100 },
        prd: {
          postgresVersion: '16',
          account: '123456789012',
          region: 'us-west-2',
          ecrImageRetention: 300,
        },
        other: { postgresVersion: '16', account: '210987654321', ecrImageRetention: 50 },
      })
    ).not.toThrow()
  })
})

/** The site's log bucket, expiring after `days`. */
function expectLogExpiration(template: Template, days: number): void {
  template.hasResourceProperties('AWS::S3::Bucket', {
    OwnershipControls: { Rules: [{ ObjectOwnership: 'ObjectWriter' }] },
    LifecycleConfiguration: {
      Rules: [{ Id: 'ExpireAccessLogs', ExpirationInDays: days, Status: 'Enabled' }],
    },
  })
}

describe('S3 buckets', () => {
  it('refuse requests not made over TLS, on the resource bucket and the log bucket', () => {
    const template = stackTemplate(synthStage({}), 'KukanStack')
    const buckets = Object.keys(template.findResources('AWS::S3::Bucket'))
    expect(buckets).toHaveLength(2)
    const policies = template.findResources('AWS::S3::BucketPolicy', {
      Properties: {
        PolicyDocument: {
          Statement: Match.arrayWith([
            Match.objectLike({
              Effect: 'Deny',
              Action: 's3:*',
              Condition: { Bool: { 'aws:SecureTransport': 'false' } },
            }),
          ]),
        },
      },
    })
    const guarded = Object.values(policies).map(
      (p) => (p.Properties as { Bucket: { Ref: string } }).Bucket.Ref
    )
    expect(guarded.sort()).toEqual(buckets.sort())
  })
})

describe('CloudFront access logs', () => {
  it('takes the retention from cdnLogRetentionDays', () => {
    expectLogExpiration(stackTemplate(synthStage({ cdnLogRetentionDays: 30 }), 'KukanStack'), 30)
  })

  it('goes without logs in an opt-in region, where legacy logging cannot deliver', () => {
    const stage = synthStage({ region: 'af-south-1' })
    const template = stackTemplate(stage, 'KukanStack')
    template.resourceCountIs('AWS::Glue::Table', 0)
    template.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: Match.objectLike({ Logging: Match.absent() }),
    })
    Annotations.fromStack(stackOf(stage, 'KukanStack')).hasWarning(
      '*',
      Match.stringLikeRegexp('access logs are off.*af-south-1')
    )
  })

  it('treats a region CDK does not know as opt-in', () => {
    expect(supportsLegacyCdnLogging('ap-northeast-1')).toBe(true)
    expect(supportsLegacyCdnLogging('xx-new-1')).toBe(false)
  })

  it('rejects a non-positive retention at synth', () => {
    expect(() => synthStage({ cdnLogRetentionDays: 0 })).toThrow(/cdnLogRetentionDays must be/)
  })
})

describe('WAF rate-based rules and log (ADR-027 supplement)', () => {
  // The WebACL is created only with the global stack; a domain brings it in
  const edge = {
    domainName: 'data.example.jp',
    hostedZoneId: 'Z0000000000000000000',
    hostedZoneName: 'example.jp',
  }
  type Rule = { Name: string; Priority: number; Action: unknown; Statement: unknown }
  /** The WebACL's rules by name, and the ACL's other properties. */
  const webAcl = (template: Template) => {
    const [acl] = Object.values(template.findResources('AWS::WAFv2::WebACL'))
    const props = acl.Properties as { Rules: Rule[]; CustomResponseBodies?: unknown }
    return { ...props, rules: Object.fromEntries(props.Rules.map((r) => [r.Name, r])) }
  }
  const globalOf = (config: Parameters<typeof synthStage>[0]) =>
    stackTemplate(synthStage({ ...edge, ...config }), 'KukanGlobalStack')
  /** The global stack with `waf` omitted, synthesized once (a synth costs about half a second). */
  const defaults = globalOf({})

  it('blocks over the defaults, the sign-in API on a limit of its own, after the managed groups', () => {
    const { rules } = webAcl(defaults)
    expect(rules.RateLimitAll).toMatchObject({
      Priority: 40,
      Action: { Block: expect.anything() as unknown },
      Statement: {
        RateBasedStatement: { AggregateKeyType: 'IP', Limit: 2000, EvaluationWindowSec: 300 },
      },
      VisibilityConfig: { MetricName: 'kukan-waf-rate-all', SampledRequestsEnabled: true },
    })
    expect(rules.RateLimitAuth).toMatchObject({
      Priority: 50,
      Action: { Block: expect.anything() as unknown },
      Statement: {
        RateBasedStatement: { AggregateKeyType: 'IP', Limit: 100, EvaluationWindowSec: 300 },
      },
      VisibilityConfig: { MetricName: 'kukan-waf-rate-auth', SampledRequestsEnabled: true },
    })
    expect(Math.max(...Object.values(rules).map((r) => r.Priority))).toBe(50)
  })

  it('only counts the common rules a catalog API trips in ordinary use, and blocks on the rest', () => {
    const { rules } = webAcl(defaults)
    const group = (name: string) =>
      (rules[name].Statement as { ManagedRuleGroupStatement: Record<string, unknown> })
        .ManagedRuleGroupStatement
    expect(rules.AWSManagedRulesCommonRuleSet).toMatchObject({ OverrideAction: { None: {} } })
    expect(group('AWSManagedRulesCommonRuleSet').RuleActionOverrides).toEqual([
      { Name: 'SizeRestrictions_BODY', ActionToUse: { Count: {} } },
      { Name: 'GenericRFI_BODY', ActionToUse: { Count: {} } },
    ])
    expect(group('AWSManagedRulesKnownBadInputsRuleSet')).not.toHaveProperty('RuleActionOverrides')
    expect(group('AWSManagedRulesAmazonIpReputationList')).not.toHaveProperty('RuleActionOverrides')
  })

  it('blocks a body past the inspection limit, before the managed groups read only its head, but a file to the upload route', () => {
    const { rules } = webAcl(defaults)
    expect(rules.BlockUninspectedBody).toEqual({
      Name: 'BlockUninspectedBody',
      Priority: 5,
      Action: { Block: { CustomResponse: { ResponseCode: 413 } } },
      Statement: {
        AndStatement: {
          Statements: [
            {
              SizeConstraintStatement: {
                FieldToMatch: { Body: { OversizeHandling: 'MATCH' } },
                ComparisonOperator: 'GT',
                Size: 16384,
                TextTransformations: [{ Priority: 0, Type: 'NONE' }],
              },
            },
            {
              NotStatement: {
                Statement: {
                  RegexMatchStatement: {
                    FieldToMatch: { UriPath: {} },
                    RegexString: '^/api/v1/resources/[0-9a-fA-F-]{36}/upload$',
                    TextTransformations: [{ Priority: 0, Type: 'NONE' }],
                  },
                },
              },
            },
          ],
        },
      },
      VisibilityConfig: {
        SampledRequestsEnabled: true,
        CloudWatchMetricsEnabled: true,
        MetricName: 'kukan-waf-body-size',
      },
    })
  })

  it('leaves the cached static assets out of the catch-all count, and counts only the sign-in API in the other', () => {
    const { rules } = webAcl(defaults)
    const scopeDown = (rule: Rule) =>
      (rule.Statement as { RateBasedStatement: { ScopeDownStatement: unknown } }).RateBasedStatement
        .ScopeDownStatement
    const startsWith = (prefix: string, ...types: string[]) => ({
      ByteMatchStatement: {
        FieldToMatch: { UriPath: {} },
        PositionalConstraint: 'STARTS_WITH',
        SearchString: prefix,
        TextTransformations: types.map((Type, Priority) => ({ Priority, Type })),
      },
    })
    const lacks = (needle: string) => ({
      NotStatement: {
        Statement: {
          ByteMatchStatement: {
            FieldToMatch: { UriPath: {} },
            PositionalConstraint: 'CONTAINS',
            SearchString: needle,
            TextTransformations: [{ Priority: 0, Type: 'NONE' }],
          },
        },
      },
    })
    // Static only on the raw path with nothing ambiguous in it
    expect(scopeDown(rules.RateLimitAll)).toEqual({
      NotStatement: {
        Statement: {
          AndStatement: {
            Statements: [
              {
                OrStatement: {
                  Statements: [
                    startsWith('/_next/static/', 'NONE'),
                    startsWith('/vendor/ibis-office/', 'NONE'),
                  ],
                },
              },
              lacks('..'),
              lacks('%'),
              lacks('\\'),
            ],
          },
        },
      },
    })
    expect(scopeDown(rules.RateLimitAuth)).toEqual({
      OrStatement: {
        Statements: [
          startsWith('/api/auth/', 'URL_DECODE'),
          startsWith('/api/auth/', 'URL_DECODE', 'NORMALIZE_PATH_WIN'),
        ],
      },
    })
  })

  it('takes the limits from the environment', () => {
    const { rules } = webAcl(globalOf({ waf: { rateLimit: { limit: 500, authLimit: 20 } } }))
    expect(rules.RateLimitAll).toMatchObject({ Statement: { RateBasedStatement: { Limit: 500 } } })
    expect(rules.RateLimitAuth).toMatchObject({ Statement: { RateBasedStatement: { Limit: 20 } } })
  })

  it('answers 429 with a plain-text body, so a rate block reads apart from an origin 403', () => {
    const { rules, CustomResponseBodies } = webAcl(defaults)
    const block = {
      Block: {
        CustomResponse: {
          ResponseCode: 429,
          CustomResponseBodyKey: 'rate-limited',
          ResponseHeaders: [{ Name: 'Retry-After', Value: '300' }],
        },
      },
    }
    expect(rules.RateLimitAll.Action).toEqual(block)
    expect(rules.RateLimitAuth.Action).toEqual(block)
    expect(CustomResponseBodies).toEqual({
      'rate-limited': { ContentType: 'TEXT_PLAIN', Content: expect.any(String) as string },
    })
    expect(
      (CustomResponseBodies as { 'rate-limited': { Content: string } })['rate-limited'].Content
    ).toMatch(/retry/i)
  })

  it('only counts in count mode, with no 429 body to send', () => {
    const { rules, CustomResponseBodies } = webAcl(
      globalOf({ waf: { rateLimit: { mode: 'count' } } })
    )
    expect(rules.RateLimitAll.Action).toEqual({ Count: {} })
    expect(rules.RateLimitAuth.Action).toEqual({ Count: {} })
    expect(CustomResponseBodies).toBeUndefined()
  })

  it('makes an IP set per address version of the exempt ranges, and none without them', () => {
    defaults.resourceCountIs('AWS::WAFv2::IPSet', 0)

    const mixed = globalOf({
      waf: {
        rateLimit: { exemptIpRanges: ['203.0.113.0/24', '2001:db8::/32', '198.51.100.7/32'] },
      },
    })
    mixed.resourceCountIs('AWS::WAFv2::IPSet', 2)
    // The retained WebACL references them: deleting one with the stack would fail
    expect(
      Object.values(mixed.findResources('AWS::WAFv2::IPSet')).map((r) => r.DeletionPolicy as string)
    ).toEqual(['Retain', 'Retain'])
    mixed.hasResourceProperties('AWS::WAFv2::IPSet', {
      Scope: 'CLOUDFRONT',
      IPAddressVersion: 'IPV4',
      Addresses: ['203.0.113.0/24', '198.51.100.7/32'],
    })
    mixed.hasResourceProperties('AWS::WAFv2::IPSet', {
      Scope: 'CLOUDFRONT',
      IPAddressVersion: 'IPV6',
      Addresses: ['2001:db8::/32'],
    })
    // Both rules skip both sets, AND-ed onto their own scope-down
    const { rules } = webAcl(mixed)
    for (const rule of [rules.RateLimitAll, rules.RateLimitAuth]) {
      const statements = (
        rule.Statement as {
          RateBasedStatement: { ScopeDownStatement: { AndStatement: { Statements: unknown[] } } }
        }
      ).RateBasedStatement.ScopeDownStatement.AndStatement.Statements
      expect(statements).toHaveLength(3)
      const skipsIpSet = {
        NotStatement: {
          Statement: { IPSetReferenceStatement: { Arn: expect.anything() as unknown } },
        },
      }
      expect(statements.slice(1)).toEqual([skipsIpSet, skipsIpSet])
    }

    const v4Only = globalOf({ waf: { rateLimit: { exemptIpRanges: ['203.0.113.0/24'] } } })
    v4Only.resourceCountIs('AWS::WAFv2::IPSet', 1)
    v4Only.hasResourceProperties('AWS::WAFv2::IPSet', { IPAddressVersion: 'IPV4' })
  })

  it('logs only what a rule counted or blocked, cookies and bearer tokens redacted, to a bucket named as AWS requires', () => {
    const template = defaults
    template.hasResourceProperties('AWS::WAFv2::LoggingConfiguration', {
      LogDestinationConfigs: [{ 'Fn::GetAtt': [Match.stringLikeRegexp('^WafLogBucket'), 'Arn'] }],
      LoggingFilter: {
        DefaultBehavior: 'DROP',
        Filters: [
          {
            Behavior: 'KEEP',
            Requirement: 'MEETS_ANY',
            Conditions: [
              { ActionCondition: { Action: 'BLOCK' } },
              { ActionCondition: { Action: 'COUNT' } },
            ],
          },
        ],
      },
      RedactedFields: [
        { SingleHeader: { Name: 'cookie' } },
        { SingleHeader: { Name: 'authorization' } },
        { SingleHeader: { Name: 'x-kukan-api-key' } },
        { SingleHeader: { Name: 'x-ckan-api-key' } },
      ],
    })
    // The same headers masked at the WebACL, which also covers the sampled requests
    template.hasResourceProperties('AWS::WAFv2::WebACL', {
      DataProtectionConfig: {
        DataProtections: [
          {
            Field: {
              FieldType: 'SINGLE_HEADER',
              FieldKeys: ['cookie', 'authorization', 'x-kukan-api-key', 'x-ckan-api-key'],
            },
            Action: 'SUBSTITUTION',
            ExcludeRuleMatchDetails: false,
            ExcludeRateBasedDetails: false,
          },
        ],
      },
    })
    template.hasResource('AWS::S3::Bucket', {
      DeletionPolicy: 'Retain',
      Properties: Match.objectLike({
        BucketName: `aws-waf-logs-kukan-dev-${TEST_ACCOUNT}`,
        LifecycleConfiguration: { Rules: [Match.objectLike({ ExpirationInDays: 90 })] },
        PublicAccessBlockConfiguration: Match.objectLike({ BlockPublicAcls: true }),
      }),
    })
    // The grants the log delivery service needs, and the configuration after them
    template.hasResourceProperties('AWS::S3::BucketPolicy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Sid: 'AWSLogDeliveryWrite',
            Principal: { Service: 'delivery.logs.amazonaws.com' },
            Action: 's3:PutObject',
            Condition: {
              StringEquals: {
                's3:x-amz-acl': 'bucket-owner-full-control',
                'aws:SourceAccount': TEST_ACCOUNT,
              },
              ArnLike: { 'aws:SourceArn': Match.anyValue() },
            },
          }),
          Match.objectLike({ Sid: 'AWSLogDeliveryAclCheck' }),
        ]),
      },
    })
    template.hasResource('AWS::WAFv2::LoggingConfiguration', {
      DependsOn: [Match.stringLikeRegexp('^WafLogBucketPolicy')],
    })
    template.hasOutput('WafLogBucketName', {})
  })

  it('keeps the log as long as the CDN log unless told otherwise', () => {
    const expiration = (template: Template) =>
      Object.values(template.findResources('AWS::S3::Bucket')).map(
        (b) =>
          (b.Properties as { LifecycleConfiguration: { Rules: { ExpirationInDays: number }[] } })
            .LifecycleConfiguration.Rules[0].ExpirationInDays
      )
    expect(expiration(globalOf({ cdnLogRetentionDays: 30 }))).toEqual([30])
    expect(
      expiration(globalOf({ cdnLogRetentionDays: 30, waf: { logging: { retentionDays: 7 } } }))
    ).toEqual([7])
  })

  it('goes without the log when logging is off', () => {
    const template = globalOf({ waf: { logging: false } })
    template.resourceCountIs('AWS::WAFv2::LoggingConfiguration', 0)
    template.resourceCountIs('AWS::S3::Bucket', 0)
    expect(template.findOutputs('WafLogBucketName')).toEqual({})
    template.resourceCountIs('AWS::WAFv2::WebACL', 1)
  })

  it('rejects at synth what AWS or the IP set would refuse at deploy', () => {
    expect(() => synthStage({ ...edge, waf: { rateLimit: { limit: 5 } } })).toThrow(
      /waf\.rateLimit\.limit must be an integer of 10 or more \(got 5\)/
    )
    expect(() => synthStage({ ...edge, waf: { rateLimit: { authLimit: 2.5 } } })).toThrow(
      /waf\.rateLimit\.authLimit must be an integer/
    )
    expect(() => synthStage({ ...edge, waf: { rateLimit: { mode: 'drop' as 'count' } } })).toThrow(
      /waf\.rateLimit\.mode must be "count" or "block"/
    )
    // A bare address, a prefix past the version's length, a short address, an octet over 255
    for (const range of [
      '203.0.113.5',
      '203.0.113.0/33',
      '0.0.0.0/0',
      '::/0',
      '2001:db8::/129',
      '1.2.3/24',
      '999.0.0.1/24',
    ]) {
      expect(() =>
        synthStage({ ...edge, waf: { rateLimit: { exemptIpRanges: [range] } } })
      ).toThrow(`exemptIpRanges entry "${range}" is not a CIDR`)
    }
    expect(() => synthStage({ ...edge, waf: { logging: { retentionDays: 0 } } })).toThrow(
      /waf\.logging\.retentionDays must be/
    )
    // Even where the WebACL is pasted in: the standalone deploy that creates
    // it reads the same entry, and the pipeline synth is where typos surface
    expect(() =>
      synthStage({
        webAclArn: `arn:aws:wafv2:us-east-1:${TEST_ACCOUNT}:global/webacl/kukan/00000000-0000-0000-0000-000000000000`,
        waf: { rateLimit: { limit: 5 } },
      })
    ).toThrow(/waf\.rateLimit\.limit/)
  })
})

describe('cpuArchitecture', () => {
  /** The task definitions' architectures and the platforms the images are built for. */
  const platforms = (cpuArchitecture?: 'x86_64' | 'arm64') => {
    const stage = synthStage({ enableOpenSearch: false, bedrock: false, cpuArchitecture })
    const template = stackTemplate(stage, 'KukanStack')
    const tasks = Object.values(template.findResources('AWS::ECS::TaskDefinition')).map(
      (def) => (def.Properties as { RuntimePlatform: { CpuArchitecture: string } }).RuntimePlatform
    )
    const stackId = stackOf(stage, 'KukanStack').artifactId
    const manifest = stage
      .synth()
      .artifacts.find(
        (artifact): artifact is cxapi.AssetManifestArtifact =>
          artifact instanceof cxapi.AssetManifestArtifact && artifact.id === `${stackId}.assets`
      )
    const images = Object.values(manifest?.contents.dockerImages ?? {}).map(
      (image) => image.source.platform
    )
    return { tasks: tasks.map((task) => task.CpuArchitecture), images }
  }

  it('runs and builds on arm64 by default', () => {
    expect(platforms()).toEqual({
      tasks: ['ARM64', 'ARM64'],
      images: ['linux/arm64', 'linux/arm64'],
    })
  })

  it('stays on x86_64 when the environment asks for it', () => {
    expect(platforms('x86_64')).toEqual({
      tasks: ['X86_64', 'X86_64'],
      images: ['linux/amd64', 'linux/amd64'],
    })
  })

  it('rejects anything else at synth', () => {
    expect(() => synthStage({ cpuArchitecture: 'amd64' as unknown as 'x86_64' })).toThrow(
      /cpuArchitecture must be "x86_64" or "arm64" \(got "amd64"\)/
    )
  })
})

describe('enableExecuteCommand', () => {
  const synth = (enableExecuteCommand?: boolean) =>
    stackTemplate(
      synthStage({ enableOpenSearch: false, bedrock: false, enableExecuteCommand }),
      'KukanStack'
    )

  it('keeps ECS Exec off on both services by default', () => {
    const template = synth()
    template.resourcePropertiesCountIs('AWS::ECS::Service', { EnableExecuteCommand: false }, 2)
    expect(execChannelGrants(template)).toHaveLength(0)
  })

  it('turns it on for both services when the environment asks for it', () => {
    const template = synth(true)
    template.resourcePropertiesCountIs('AWS::ECS::Service', { EnableExecuteCommand: true }, 2)
    expect(execChannelGrants(template)).toHaveLength(2)
    // Sessions are not logged: unset, they would go to the application logs
    template.hasResourceProperties('AWS::ECS::Cluster', {
      Configuration: { ExecuteCommandConfiguration: { Logging: 'NONE' } },
    })
  })
})

describe('malwareScan', () => {
  const template = stackTemplate(
    synthStage({ enableOpenSearch: false, bedrock: false, malwareScan: true }),
    'KukanStack'
  )

  it('scans the files served from the bucket, and tags them with the result', () => {
    const [bucketId] = Object.keys(
      template.findResources('AWS::S3::Bucket', {
        Properties: { CorsConfiguration: Match.anyValue() },
      })
    )
    template.hasResourceProperties('AWS::GuardDuty::MalwareProtectionPlan', {
      ProtectedResource: {
        S3Bucket: { BucketName: { Ref: bucketId }, ObjectPrefixes: ['resources/'] },
      },
      Actions: { Tagging: { Status: 'ENABLED' } },
    })
  })

  it('gives GuardDuty the permissions its documentation asks for', () => {
    const inScan = (type: string) =>
      Object.entries(template.findResources(type))
        .filter(([id]) => id.startsWith('MalwareScan'))
        .map(([, resource]) => resource.Properties)
    expect([...inScan('AWS::IAM::Role'), ...inScan('AWS::IAM::Policy')]).toMatchSnapshot()
  })

  it('makes the plan once its role may reach the bucket', () => {
    const [plan] = Object.values(
      template.findResources('AWS::GuardDuty::MalwareProtectionPlan')
    ) as { DependsOn: string[] }[]
    expect(plan.DependsOn).toEqual([
      expect.stringMatching(/^MalwareScanRoleDefaultPolicy/),
      expect.stringMatching(/^MalwareScanRole/),
    ])
  })

  it('lets the worker alone ask for a scan', () => {
    const grants = Object.entries(template.findResources('AWS::IAM::Policy')).filter(([, policy]) =>
      JSON.stringify(policy).includes('guardduty:SendObjectMalwareScan')
    )
    expect(grants.map(([id]) => id)).toEqual([expect.stringMatching(/^WorkerService/)])
  })
})

describe('rdsCaCertificate', () => {
  const synth = (dbEngine: 'rds' | 'aurora', rdsCaCertificate?: 'rds-ca-rsa4096-g1') =>
    stackTemplate(
      synthStage({
        scale: dbEngine === 'aurora' ? 'large' : 'small',
        dbEngine,
        enableOpenSearch: false,
        bedrock: false,
        rdsCaCertificate,
      }),
      'KukanStack'
    )
  /** The CA each database instance names. */
  const pinned = (template: Template) =>
    Object.values(template.findResources('AWS::RDS::DBInstance')).map(
      (def) => (def.Properties as { CACertificateIdentifier?: string }).CACertificateIdentifier
    )

  it('names the CA every Region offers', () => {
    expect(pinned(synth('rds'))).toEqual(['rds-ca-rsa2048-g1'])
  })

  it('names it on each Aurora instance, the writer and the readers', () => {
    expect(pinned(synth('aurora'))).toEqual(['rds-ca-rsa2048-g1', 'rds-ca-rsa2048-g1'])
  })

  it('takes another CA when the environment asks for it', () => {
    expect(pinned(synth('rds', 'rds-ca-rsa4096-g1'))).toEqual(['rds-ca-rsa4096-g1'])
  })

  it('rejects a name RDS does not offer at synth', () => {
    expect(() =>
      synthStage({ rdsCaCertificate: 'rds-ca-2019' as unknown as 'rds-ca-rsa2048-g1' })
    ).toThrow(/rdsCaCertificate must be one of .* \(got "rds-ca-2019"\)/)
  })

  it('has the web and worker verify the server against the bundle the images hold', () => {
    const template = synth('rds')
    for (const container of ['Web', 'Worker']) {
      expectContainerEnv(template, container, POSTGRES_TLS_ENVIRONMENT)
    }
    // Only the Dockerfile puts the bundle there: a path the image lacks would
    // pass synth and fail every connection after the deploy
    const dockerfile = readFileSync(new URL('../../../Dockerfile', import.meta.url), 'utf8')
    expect(dockerfile).toContain(` ${POSTGRES_TLS_ENVIRONMENT.POSTGRES_SSLROOTCERT}\n`)
  })
})

describe('postgresVersion', () => {
  type Db = {
    postgresVersion?: '16' | '18'
    postgresMinorVersion?: string
    postgresLogicalReplication?: boolean
  }
  const synth = (dbEngine: 'rds' | 'aurora', db: Db = {}) =>
    stackTemplate(
      synthStage({
        scale: dbEngine === 'aurora' ? 'large' : 'small',
        dbEngine,
        enableOpenSearch: false,
        bedrock: false,
        ...db,
      }),
      'KukanStack'
    )
  const resourceType = { rds: 'AWS::RDS::DBInstance', aurora: 'AWS::RDS::DBCluster' } as const
  const groupType = {
    rds: 'AWS::RDS::DBParameterGroup',
    aurora: 'AWS::RDS::DBClusterParameterGroup',
  } as const
  const groupNameKey = { rds: 'DBParameterGroupName', aurora: 'DBClusterParameterGroupName' }
  /** The database's version, the group it uses, every group's family, and its replication. */
  const database = (dbEngine: 'rds' | 'aurora', db?: Db) => {
    const template = synth(dbEngine, db)
    const [instance] = Object.values(template.findResources(resourceType[dbEngine]))
    const groups = template.findResources(groupType[dbEngine])
    const used = (instance.Properties[groupNameKey[dbEngine]] as { Ref: string }).Ref
    return {
      version: instance.Properties.EngineVersion as string,
      used: groups[used].Properties.Family as string,
      families: Object.values(groups).map((g) => g.Properties.Family as string),
      replication: Object.values(groups).map(
        (g) =>
          (g.Properties.Parameters as Record<string, string> | undefined)?.[
            'rds.logical_replication'
          ]
      ),
    }
  }

  it('runs 16 with a group for 18 ready', () => {
    expect(database('rds', { postgresVersion: '16' })).toEqual({
      version: '16',
      used: 'postgres16',
      families: ['postgres16', 'postgres18'],
      replication: [undefined, undefined],
    })
    expect(database('aurora', { postgresVersion: '16' })).toEqual({
      version: '16',
      used: 'aurora-postgresql16',
      families: ['aurora-postgresql16', 'aurora-postgresql18'],
      replication: [undefined, undefined],
    })
  })

  // The 16 group outlives the move: the old database still uses it after a
  // blue/green switchover, so the template must not delete it then
  it('runs 18 on its own group and keeps the 16 one', () => {
    expect(database('rds', { postgresVersion: '18' })).toEqual({
      version: '18',
      used: 'postgres18',
      families: ['postgres16', 'postgres18'],
      replication: [undefined, undefined],
    })
    expect(database('aurora', { postgresVersion: '18' })).toEqual({
      version: '18',
      used: 'aurora-postgresql18',
      families: ['aurora-postgresql16', 'aurora-postgresql18'],
      replication: [undefined, undefined],
    })
  })

  // Off by default: it keeps an Aurora writer from pausing at 0 ACUs
  it('turns logical replication on for a blue/green upgrade only on request', () => {
    for (const dbEngine of ['rds', 'aurora'] as const) {
      expect(database(dbEngine, { postgresLogicalReplication: true }).replication).toEqual([
        '1',
        '1',
      ])
    }
  })

  // After a blue/green switchover onto a minor newer than the default: the
  // major alone would ask RDS to go down to the default minor
  it('names a full version on the database alone when postgresMinorVersion is set', () => {
    const groupNames = (dbEngine: 'rds' | 'aurora', db?: Db) =>
      Object.values(synth(dbEngine, db).findResources(groupType[dbEngine])).map(
        (g) => g.Properties[groupNameKey[dbEngine]] as string
      )
    for (const dbEngine of ['rds', 'aurora'] as const) {
      const family = dbEngine === 'rds' ? 'postgres' : 'aurora-postgresql'
      expect(database(dbEngine, { postgresVersion: '18', postgresMinorVersion: '18.7' })).toEqual({
        version: '18.7',
        used: `${family}18`,
        families: [`${family}16`, `${family}18`],
        replication: [undefined, undefined],
      })
      expect(groupNames(dbEngine, { postgresVersion: '18', postgresMinorVersion: '18.7' })).toEqual(
        groupNames(dbEngine, { postgresVersion: '18' })
      )
    }
  })

  it('rejects a postgresMinorVersion that is not <major>.<minor> of postgresVersion', () => {
    expect(() => synthStage({ postgresVersion: '18', postgresMinorVersion: '18' })).toThrow(
      /postgresMinorVersion must be <major>\.<minor>, e\.g\. '18\.7' \(got "18"\)/
    )
    expect(() => synthStage({ postgresVersion: '18', postgresMinorVersion: '18.7.1' })).toThrow(
      /postgresMinorVersion must be <major>\.<minor>/
    )
    expect(() => synthStage({ postgresVersion: '18', postgresMinorVersion: '16.13' })).toThrow(
      "postgresMinorVersion '16.13' is not a version of postgresVersion '18'"
    )
  })

  // Env-only, as postgresVersion: a -c would move the version for one deploy
  it('ignores postgresMinorVersion from -c', () => {
    const version = (context: Record<string, unknown>) => {
      const [instance] = Object.values(
        stackTemplate(
          synthStage({ enableOpenSearch: false, bedrock: false, postgresVersion: '18' }, context),
          'KukanStack'
        ).findResources('AWS::RDS::DBInstance')
      )
      return instance.Properties.EngineVersion as string
    }
    expect(version({ postgresMinorVersion: '18.7' })).toBe('18')
  })

  it('warns at synth while the database is behind the recommended version', () => {
    const warned = (postgresVersion: '16' | '18') =>
      Annotations.fromStack(
        stackOf(
          synthStage({ enableOpenSearch: false, bedrock: false, postgresVersion }),
          'KukanStack'
        )
      ).findWarning('*', Match.stringLikeRegexp('postgresVersion')).length
    expect(warned('16')).toBe(1)
    expect(warned('18')).toBe(0)
  })

  // No default: one would upgrade every environment that left it out the day
  // the default moved
  it('requires every environment to name its version', () => {
    expect(() => synthStage({ postgresVersion: undefined })).toThrow(/postgresVersion is required/)
  })

  it('rejects a version it does not offer at synth', () => {
    expect(() => synthStage({ postgresVersion: 17 as unknown as '18' })).toThrow(
      /postgresVersion must be one of '16', '18' \(got 17\)/
    )
  })
})

/**
 * Assert a container's environment: a string is the value it must have,
 * `undefined` that the variable must be absent.
 */
/** Task-role statements that let a task call the search domain. */
function searchGrants(template: Template) {
  return Object.values(template.findResources('AWS::IAM::Policy')).flatMap((r) =>
    (
      r as { Properties: { PolicyDocument: { Statement: { Action: unknown }[] } } }
    ).Properties.PolicyDocument.Statement.filter((st) => st.Action === 'es:ESHttp*')
  )
}

function expectContainerEnv(
  template: Template,
  container: string,
  expected: Record<string, unknown>
) {
  const env = containerEnvs(template)[container] ?? {}
  for (const [name, value] of Object.entries(expected)) {
    expect(env[name], name).toEqual(value)
  }
}

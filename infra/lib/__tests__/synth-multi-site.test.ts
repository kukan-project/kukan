/**
 * Synth tests for the multi-site shape (ADR-041): SharedStack + SiteStack × N.
 * The single-site golden snapshots (synth-single-site.test.ts) must stay
 * untouched by anything asserted here — that is the drift guard between the
 * two shapes.
 */

import { describe, it, expect } from 'vitest'
import { Annotations, Match, Template } from 'aws-cdk-lib/assertions'
import * as cdk from 'aws-cdk-lib'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  CLOUDFRONT_POLICIES_PER_SITE,
  DERIVED_ALB_PRIORITY_MAX,
  DERIVED_ALB_PRIORITY_MIN,
  RDS_DEFAULT_INSTANCE_CLASS,
  resolveAlbPriority,
  resolveSiteConfig,
  validateSites,
  type EnvironmentConfig,
  type SiteConfig,
} from '../config.js'
import { pascal } from '../naming.js'
import { buildPipelines } from '../stacks/pipeline-stack.js'
import {
  bedrockProfiles,
  CDN_LOG_BUCKET,
  containerEnvs,
  hsts,
  execChannelGrants,
  normalize,
  searchSiteRoles,
  stackTemplate,
  synthStage,
  tagValues,
  taskRoleNames,
  testApp,
  TEST_ACCOUNT,
  TEST_REGION,
} from './helpers/synth.js'

const SONNET = 'jp.anthropic.claude-sonnet-4-6'
const NOVA = 'jp.amazon.nova-2-lite-v1:0'

const MULTI_SITE: Omit<EnvironmentConfig, 'account'> = {
  postgresVersion: '16',
  scale: 'medium',
  sites: [
    {
      name: 'citya',
      domainName: 'catalog.city-a.example.jp',
      hostedZoneId: 'Z0000000000000000000',
      hostedZoneName: 'city-a.example.jp',
      certificateArn: `arn:aws:acm:us-east-1:${TEST_ACCOUNT}:certificate/00000000-0000-0000-0000-000000000000`,
      webAclArn: `arn:aws:wafv2:us-east-1:${TEST_ACCOUNT}:global/webacl/kukan/00000000-0000-0000-0000-000000000000`,
      enableGa4DataApi: true,
      nameSiteInUserAgent: true,
      hstsIncludeSubDomains: true,
    },
    {
      name: 'cityb',
      enableWaf: false,
      nameSiteInUserAgent: true,
      generatorMeta: false,
      cspMode: 'report-only',
      trashRetentionDays: 0,
      signInLogRetentionDays: 90,
      auditLogRetentionDays: 0,
    },
  ],
}

describe('multi-site (medium / aurora / OpenSearch / 2 sites)', () => {
  const stage = synthStage(MULTI_SITE)
  const shared = stackTemplate(stage, 'KukanSharedStack')
  const siteA = stackTemplate(stage, 'KukanSiteStackCitya')
  const siteB = stackTemplate(stage, 'KukanSiteStackCityb')

  it('matches the golden shared template', () => {
    expect(normalize(shared)).toMatchSnapshot()
  })

  it('upgrades the shared OpenSearch domain in place, so a version bump never empties it', () => {
    const domains = Object.values(shared.findResources('AWS::OpenSearchService::Domain'))
    expect(domains).toHaveLength(1)
    expect(domains[0].UpdatePolicy).toEqual({ EnableVersionUpgrade: true })
  })

  it('matches the golden site templates', () => {
    expect(normalize(siteA)).toMatchSnapshot()
    expect(normalize(siteB)).toMatchSnapshot()
  })

  it('creates the CloudFront policies the quota warning counts', () => {
    const { cache, responseHeaders } = CLOUDFRONT_POLICIES_PER_SITE
    siteA.resourceCountIs('AWS::CloudFront::CachePolicy', cache.fargate)
    siteA.resourceCountIs('AWS::CloudFront::ResponseHeadersPolicy', responseHeaders.fargate)
  })

  it('turns the generator meta off for the one site that asks, and sets nothing for the rest', () => {
    expect(containerEnvs(siteA).Web).not.toHaveProperty('GENERATOR_META_ENABLED')
    expect(containerEnvs(siteB).Web.GENERATOR_META_ENABLED).toBe('false')
    expect(containerEnvs(siteB).Worker).not.toHaveProperty('GENERATOR_META_ENABLED')
  })

  it('keeps the CSP report-only on the one site that asks, and sets nothing for the rest (ADR-071)', () => {
    expect(containerEnvs(siteA).Web).not.toHaveProperty('CSP_MODE')
    expect(containerEnvs(siteB).Web.CSP_MODE).toBe('report-only')
    expect(containerEnvs(siteB).Worker).not.toHaveProperty('CSP_MODE')
  })

  it('tells the web and the worker of the site that asks how long the trash is kept (ADR-082)', () => {
    for (const container of ['Web', 'Worker'] as const) {
      expect(containerEnvs(siteA)[container]).not.toHaveProperty('TRASH_RETENTION_DAYS')
      expect(containerEnvs(siteB)[container].TRASH_RETENTION_DAYS).toBe('0')
    }
  })

  it('tells the worker of the site that asks how long sign-ins are kept (ADR-084)', () => {
    expect(containerEnvs(siteA).Worker).not.toHaveProperty('SIGN_IN_LOG_RETENTION_DAYS')
    expect(containerEnvs(siteB).Worker.SIGN_IN_LOG_RETENTION_DAYS).toBe('90')
    expect(containerEnvs(siteB).Web).not.toHaveProperty('SIGN_IN_LOG_RETENTION_DAYS')
  })

  it('tells the worker of the site that asks how long the audit log is kept (ADR-085)', () => {
    expect(containerEnvs(siteA).Worker).not.toHaveProperty('AUDIT_LOG_RETENTION_DAYS')
    expect(containerEnvs(siteB).Worker.AUDIT_LOG_RETENTION_DAYS).toBe('0')
    expect(containerEnvs(siteB).Web).not.toHaveProperty('AUDIT_LOG_RETENTION_DAYS')
  })

  it('binds the subdomains to HTTPS only on the site that asks (ADR-071)', () => {
    expect(hsts(siteA)).toEqual({
      AccessControlMaxAgeSec: 31536000,
      IncludeSubdomains: true,
      Preload: false,
      Override: true,
    })
    expect(hsts(siteB).IncludeSubdomains).toBe(false)
  })

  it("tags every resource with its environment, and each site's with its site", () => {
    expect(tagValues(shared, 'kukan:env')).toEqual(new Set(['dev']))
    expect(tagValues(shared, 'kukan:site')).toEqual(new Set(['_shared']))
    expect(tagValues(siteA, 'kukan:env')).toEqual(new Set(['dev']))
    expect(tagValues(siteA, 'kukan:site')).toEqual(new Set(['citya']))
    expect(tagValues(siteB, 'kukan:site')).toEqual(new Set(['cityb']))
  })

  it('gives each site its own Bedrock profiles, so its calls carry its tags', () => {
    expect(bedrockProfiles(shared)).toEqual([])
    for (const [site, template] of [
      ['citya', siteA],
      ['cityb', siteB],
    ] as const) {
      const profiles = bedrockProfiles(template)
      expect(profiles.map((p) => p.model).sort()).toEqual([
        'cohere.embed-v4:0',
        'jp.anthropic.claude-haiku-5-5',
      ])
      for (const { name } of profiles) expect(name).toMatch(`kukan-dev-${site}-ai-`)
    }
  })

  it('keeps shared boxes on env-level names', () => {
    shared.hasResourceProperties('AWS::RDS::DBCluster', { DBClusterIdentifier: 'kukan-dev' })
    shared.hasResourceProperties('AWS::OpenSearchService::Domain', {
      DomainName: 'kukan-dev-search',
    })
    shared.hasResourceProperties('AWS::ECS::Cluster', { ClusterName: 'kukan-dev' })
  })

  it('publishes the shared surface as SSM parameters', () => {
    for (const suffix of [
      'vpc/id',
      'vpc/azs',
      'vpc/public-subnet-ids',
      'vpc/isolated-subnet-ids',
      'sg/alb',
      'sg/web',
      'sg/worker',
      'sg/db-access',
      'ecs/cluster-name',
      'alb/listener-arn',
      'alb/dns-name',
      'cloudfront/vpc-origin-id',
      'db/endpoint',
      'db/port',
      'db/master-secret-arn',
      'search/endpoint',
    ]) {
      shared.hasResourceProperties('AWS::SSM::Parameter', {
        Name: `/kukan/dev/shared/${suffix}`,
      })
    }
  })

  it('creates one shared ALB with a 404 default action and one VPC origin (ADR-049)', () => {
    shared.resourceCountIs('AWS::ElasticLoadBalancingV2::LoadBalancer', 1)
    shared.hasResourceProperties('AWS::ElasticLoadBalancingV2::LoadBalancer', {
      Scheme: 'internal',
      Type: 'application',
    })
    shared.hasResourceProperties('AWS::ElasticLoadBalancingV2::Listener', {
      Port: 80,
      DefaultActions: [
        Match.objectLike({
          Type: 'fixed-response',
          FixedResponseConfig: Match.objectLike({ StatusCode: '404' }),
        }),
      ],
    })
    // The VPC origin must speak what the listener listens on
    shared.hasResourceProperties('AWS::CloudFront::VpcOrigin', {
      VpcOriginEndpointConfig: Match.objectLike({
        HTTPPort: 80,
        OriginProtocolPolicy: 'http-only',
      }),
    })
    shared.resourceCountIs('AWS::CloudFront::VpcOrigin', 1)
  })

  it('attaches each site to the shared ALB by its X-Kukan-Site header (ADR-049)', () => {
    for (const [template, site] of [
      [siteA, 'citya'],
      [siteB, 'cityb'],
    ] as const) {
      // No ALB / VPC origin of its own — the site rides on the shared ones
      template.resourceCountIs('AWS::ElasticLoadBalancingV2::LoadBalancer', 0)
      template.resourceCountIs('AWS::CloudFront::VpcOrigin', 0)
      template.resourceCountIs('AWS::ElasticLoadBalancingV2::TargetGroup', 1)
      template.hasResourceProperties('AWS::ElasticLoadBalancingV2::ListenerRule', {
        Priority: resolveAlbPriority({ name: site }),
        Conditions: [
          {
            Field: 'http-header',
            HttpHeaderConfig: { HttpHeaderName: 'X-Kukan-Site', Values: [`kukan-dev-${site}`] },
          },
        ],
      })
      // The rule is owned by WebService (not the listener import) so it inherits
      // the site-database dependency and its logical id survives import moves
      template.hasResource('AWS::ElasticLoadBalancingV2::ListenerRule', {
        DependsOn: Match.arrayWith([Match.stringLikeRegexp('^SiteDatabase')]),
      })
      expect(
        Object.keys(template.findResources('AWS::ElasticLoadBalancingV2::ListenerRule'))
      ).toEqual([expect.stringMatching(/^WebServiceSiteRule/)])
      template.hasResourceProperties('AWS::CloudFront::Distribution', {
        DistributionConfig: Match.objectLike({
          Origins: [
            Match.objectLike({
              OriginCustomHeaders: [
                { HeaderName: 'X-Kukan-Site', HeaderValue: `kukan-dev-${site}` },
              ],
              VpcOriginConfig: Match.objectLike({ VpcOriginId: Match.anyValue() }),
            }),
          ],
        }),
      })
      // The shared ALB's name is the SharedStack's SSM parameter, not N site outputs
      expect(
        (template.toJSON() as { Outputs?: Record<string, unknown> }).Outputs
      ).not.toHaveProperty('AlbDnsName')
    }
  })

  it('pins DesiredCount to the minimum — the budget counts only minSize new tasks', () => {
    // medium preset: web minSize 1, worker minTasks 1. Removing the pin from the
    // service constructs must fail here, not as an accepted snapshot diff
    // (config validateSites relies on it)
    for (const template of [siteA, siteB]) {
      template.hasResourceProperties('AWS::ECS::Service', {
        ServiceName: Match.stringLikeRegexp('-web$'),
        DesiredCount: 1,
      })
      template.hasResourceProperties('AWS::ECS::Service', {
        ServiceName: Match.stringLikeRegexp('-worker$'),
        DesiredCount: 1,
      })
    }
  })

  it('extends physical names with the site segment', () => {
    siteA.hasResourceProperties('AWS::ServiceDiscovery::Service', {
      Name: 'kukan-dev-citya-worker',
    })
    siteA.hasResourceProperties('AWS::ECS::Service', { ServiceName: 'kukan-dev-citya-web' })
    siteA.hasResourceProperties('AWS::ECS::Service', { ServiceName: 'kukan-dev-citya-worker' })
    siteB.hasResourceProperties('AWS::ECS::Service', { ServiceName: 'kukan-dev-cityb-web' })
  })

  it('wires per-site database and index prefix into the containers', () => {
    for (const [template, site] of [
      [siteA, 'citya'],
      [siteB, 'cityb'],
    ] as const) {
      template.hasResourceProperties('AWS::ECS::TaskDefinition', {
        ContainerDefinitions: Match.arrayWith([
          Match.objectLike({
            Environment: Match.arrayWith([
              { Name: 'POSTGRES_DB', Value: `kukan_${site}` },
              { Name: 'OPENSEARCH_INDEX_PREFIX', Value: `kukan-dev-${site}` },
            ]),
          }),
        ]),
      })
    }
  })

  it('gives each site its own OpenSearch role on its own indexes, from the shared stack (ADR-069)', () => {
    shared.hasResourceProperties('AWS::OpenSearchService::Domain', {
      AdvancedSecurityOptions: Match.objectLike({
        Enabled: true,
        InternalUserDatabaseEnabled: false,
      }),
    })
    shared.hasResourceProperties('AWS::IAM::Role', { RoleName: 'kukan-dev-search-admin' })
    expect(searchSiteRoles(shared)).toEqual(
      ['citya', 'cityb'].map((site) => ({
        name: `kukan-dev-${site}`,
        indexPatterns: [`kukan-dev-${site}-search*`],
        backendRoles: [
          `arn:aws:iam::${TEST_ACCOUNT}:role/kukan-dev-${site}-web-task`,
          // Mapped on Fargate too, for a switch to Web Functions (ADR-068)
          `arn:aws:iam::${TEST_ACCOUNT}:role/kukan-dev-${site}-web-fn-exec`,
          `arn:aws:iam::${TEST_ACCOUNT}:role/kukan-dev-${site}-worker-task`,
        ],
      }))
    )
    // The names the mappings expect are the names the sites give their roles
    expect(taskRoleNames(siteA).sort()).toEqual([
      'kukan-dev-citya-web-task',
      'kukan-dev-citya-worker-task',
    ])
    expect(taskRoleNames(siteB).sort()).toEqual([
      'kukan-dev-cityb-web-task',
      'kukan-dev-cityb-worker-task',
    ])
    for (const site of [siteA, siteB]) {
      expect(site.findResources('Custom::KukanSearchSiteRoles')).toEqual({})
    }
  })

  it('creates the site database custom resource', () => {
    siteA.hasResourceProperties('Custom::KukanSiteDatabase', {
      DbName: 'kukan_citya',
    })
  })

  // A value new on every synth sends every deploy an Update, so the handler
  // updates the extensions after an automatic minor upgrade too
  it('gives the site database custom resource a value new on every synth', () => {
    for (const site of [siteA, siteB]) {
      const [resource] = Object.values(site.findResources('Custom::KukanSiteDatabase'))
      expect(resource.Properties.DeployNonce).toEqual(expect.any(String))
    }
  })

  it('uses no CloudFormation exports between stacks', () => {
    for (const template of [shared, siteA, siteB]) {
      const outputs = (template.toJSON() as { Outputs?: Record<string, { Export?: unknown }> })
        .Outputs
      for (const [key, output] of Object.entries(outputs ?? {})) {
        expect(output.Export, `Output ${key} must not be exported`).toBeUndefined()
      }
    }
  })

  it('deploys shared → canary site → remaining sites', () => {
    const stacks = Object.fromEntries(
      ['KukanSharedStack', 'KukanSiteStackCitya', 'KukanSiteStackCityb'].map((id) => [
        id,
        stage.node.findChild(id) as cdk.Stack,
      ])
    )
    const deps = (s: cdk.Stack) => s.dependencies.map((d) => d.node.id)
    expect(deps(stacks.KukanSiteStackCitya)).toEqual(['KukanSharedStack'])
    expect(deps(stacks.KukanSiteStackCityb)).toEqual(['KukanSiteStackCitya'])
  })

  describe('enableExecuteCommand', () => {
    /** Per site: services allowing ECS Exec, and task-role policies granting it. */
    const exec = (config: Pick<EnvironmentConfig, 'enableExecuteCommand' | 'sites'>) => {
      const synthesized = synthStage({ ...MULTI_SITE, ...config })
      return Object.fromEntries(
        ['Citya', 'Cityb'].map((site) => {
          const template = stackTemplate(synthesized, `KukanSiteStack${site}`)
          const services = Object.values(template.findResources('AWS::ECS::Service'))
          return [
            site,
            {
              on: services.filter((s) => s.Properties.EnableExecuteCommand === true).length,
              grants: execChannelGrants(template).length,
            },
          ]
        })
      )
    }
    const [citya, cityb] = MULTI_SITE.sites!

    it('keeps it off on every site by default', () => {
      expect(exec({})).toEqual({ Citya: { on: 0, grants: 0 }, Cityb: { on: 0, grants: 0 } })
    })

    it('opens only the site that asks for it', () => {
      expect(exec({ sites: [citya, { ...cityb, enableExecuteCommand: true }] })).toEqual({
        Citya: { on: 0, grants: 0 },
        Cityb: { on: 2, grants: 2 },
      })
    })

    it('takes the environment value as the default, which a site overrides', () => {
      expect(
        exec({
          enableExecuteCommand: true,
          sites: [{ ...citya, enableExecuteCommand: false }, cityb],
        })
      ).toEqual({ Citya: { on: 0, grants: 0 }, Cityb: { on: 2, grants: 2 } })
    })
  })

  describe('malwareScan', () => {
    /** The sites whose bucket is scanned, with what tells their web and worker so. */
    const scanned = (config: Pick<EnvironmentConfig, 'malwareScan' | 'sites'>) => {
      const synthesized = synthStage({ ...MULTI_SITE, ...config })
      return ['Citya', 'Cityb'].filter((site) => {
        const template = stackTemplate(synthesized, `KukanSiteStack${site}`)
        const plans = Object.keys(template.findResources('AWS::GuardDuty::MalwareProtectionPlan'))
        const { Web, Worker } = containerEnvs(template)
        for (const env of [Web, Worker]) {
          expect([env.MALWARE_SCAN, env.MALWARE_SCANNER]).toEqual(
            plans.length ? ['true', 'guardduty'] : [undefined, undefined]
          )
        }
        return plans.length > 0
      })
    }
    const [citya, cityb] = MULTI_SITE.sites!

    it('scans no site by default', () => {
      expect(scanned({})).toEqual([])
    })

    it('scans only the site that asks for it', () => {
      expect(scanned({ sites: [citya, { ...cityb, malwareScan: true }] })).toEqual(['Cityb'])
    })

    it('takes the environment value as the default, which a site overrides', () => {
      expect(
        scanned({ malwareScan: true, sites: [{ ...citya, malwareScan: false }, cityb] })
      ).toEqual(['Cityb'])
    })
  })

  it('deploys sites after the canary in waves of deployConcurrency', () => {
    const sites = ['s1', 's2', 's3', 's4', 's5'].map((name) => ({ name, enableWaf: false }))
    const depsOf = (concurrency: number | undefined) => {
      // maxAcu 4 gives the budget room for two medium sites rolling at once
      const synthesized = synthStage({
        scale: 'medium',
        overrides: { db: { maxAcu: 4 } },
        sites,
        deployConcurrency: concurrency,
      })
      return Object.fromEntries(
        sites.map(({ name }) => [
          name,
          (synthesized.node.findChild(`KukanSiteStack${pascal(name)}`) as cdk.Stack).dependencies
            .map((d) => d.node.id)
            .sort(),
        ])
      )
    }
    // Default 2: canary alone, then pairs, each waiting for the whole previous wave
    expect(depsOf(undefined)).toEqual({
      s1: ['KukanSharedStack'],
      s2: ['KukanSiteStackS1'],
      s3: ['KukanSiteStackS1'],
      s4: ['KukanSiteStackS2', 'KukanSiteStackS3'],
      s5: ['KukanSiteStackS2', 'KukanSiteStackS3'],
    })
    // 1: the serial chain
    expect(depsOf(1)).toEqual({
      s1: ['KukanSharedStack'],
      s2: ['KukanSiteStackS1'],
      s3: ['KukanSiteStackS2'],
      s4: ['KukanSiteStackS3'],
      s5: ['KukanSiteStackS4'],
    })
  })

  it('gives each site its own CloudFront log bucket and table, and the environment one workgroup', () => {
    shared.resourceCountIs('AWS::CloudFront::Distribution', 0)
    shared.resourceCountIs('AWS::Glue::Database', 0)
    shared.hasResourceProperties('AWS::Athena::WorkGroup', { Name: 'kukan-dev-logs' })
    for (const [template, site] of [
      [siteA, 'citya'],
      [siteB, 'cityb'],
    ] as const) {
      template.hasResourceProperties('AWS::Glue::Database', {
        DatabaseInput: { Name: `kukan_dev_${site}_logs` },
      })
      template.resourceCountIs('AWS::Athena::WorkGroup', 0)
      template.hasOutput('CdnLogWorkGroup', { Value: 'kukan-dev-logs' })
      template.hasResourceProperties('AWS::CloudFront::Distribution', {
        DistributionConfig: Match.objectLike({
          Logging: Match.objectLike({ Bucket: CDN_LOG_BUCKET }),
        }),
      })
    }
  })
})

describe('multi-site global stack (auto-created cert/WAF, standalone mode)', () => {
  // citya: cert to create (hosted zone, no ARN) + default-on WAF without an ARN
  // cityb: no domain, default-on WAF → shares the auto-created ACL
  const stage = synthStage({
    scale: 'medium',
    sites: [
      {
        name: 'citya',
        domainName: 'catalog.city-a.example.jp',
        hostedZoneId: 'Z0000000000000000000',
        hostedZoneName: 'city-a.example.jp',
      },
      { name: 'cityb' },
    ],
  })
  const global = stackTemplate(stage, 'KukanGlobalStack')

  it('matches the golden global template', () => {
    expect(normalize(global)).toMatchSnapshot()
  })

  it('creates one cert per site domain and a single shared WebACL', () => {
    global.hasResourceProperties('AWS::CertificateManager::Certificate', {
      DomainName: 'catalog.city-a.example.jp',
    })
    global.resourceCountIs('AWS::CertificateManager::Certificate', 1)
    global.resourceCountIs('AWS::WAFv2::WebACL', 1)
  })

  it('exports the created ARNs as outputs for pipeline-mode pasting', () => {
    global.hasOutput('CertificateArnCitya', {})
    global.hasOutput('WebAclArn', {})
  })

  it("reaches the shared WebACL with the environment's waf (the rules and the log are tested single-site)", () => {
    const rate = stackTemplate(
      synthStage({
        scale: 'medium',
        waf: { rateLimit: { limit: 300 } },
        sites: [{ name: 'citya' }, { name: 'cityb' }],
      }),
      'KukanGlobalStack'
    )
    rate.hasResourceProperties('AWS::WAFv2::WebACL', {
      Rules: Match.arrayWith([
        Match.objectLike({
          Name: 'RateLimitAll',
          Statement: { RateBasedStatement: Match.objectLike({ Limit: 300 }) },
        }),
      ]),
    })
    rate.resourceCountIs('AWS::WAFv2::LoggingConfiguration', 1)
  })

  it('retains cert/WAF so an external-ARN switchover never deletes in-use resources', () => {
    // Metadata forces the DeletionPolicy change to be a recognized update
    global.hasResource('AWS::CertificateManager::Certificate', {
      DeletionPolicy: 'Retain',
      Metadata: { 'kukan:retain': Match.anyValue() },
    })
    global.hasResource('AWS::WAFv2::WebACL', {
      DeletionPolicy: 'Retain',
      Metadata: { 'kukan:retain': Match.anyValue() },
    })
  })

  it('deploys the global stack before the canary site', () => {
    const canary = stage.node.findChild('KukanSiteStackCitya') as cdk.Stack
    expect(canary.dependencies.map((d) => d.node.id)).toEqual(
      expect.arrayContaining(['KukanSharedStack', 'KukanGlobalStack'])
    )
  })
})

describe('multi-site AWS Backup (large preset)', () => {
  const stage = synthStage({
    scale: 'large',
    sites: [
      { name: 'citya', enableWaf: false },
      { name: 'cityb', enableWaf: false },
    ],
  })
  const shared = stackTemplate(stage, 'KukanSharedStack')
  const siteA = stackTemplate(stage, 'KukanSiteStackCitya')

  it('backs up the shared database once, in the shared stack', () => {
    shared.hasResourceProperties('AWS::Backup::BackupVault', {
      BackupVaultName: 'kukan-dev-backup',
    })
    shared.resourceCountIs('AWS::Backup::BackupSelection', 1)
  })

  it('backs up each site bucket in its own site-scoped vault', () => {
    siteA.hasResourceProperties('AWS::Backup::BackupVault', {
      BackupVaultName: 'kukan-dev-citya-backup',
    })
    siteA.resourceCountIs('AWS::Backup::BackupSelection', 1)
  })
})

describe('pipeline mode', () => {
  const OTHER_ACCOUNT = '210987654321'

  /** One env, one site — the smallest environment a pipeline can be built from. */
  const pipelineStack = (
    site: SiteConfig,
    targetAccount = TEST_ACCOUNT,
    app = testApp(),
    extra: Partial<EnvironmentConfig> = {}
  ) =>
    buildPipelines(app, {
      environments: {
        dev: {
          account: targetAccount,
          postgresVersion: '16',
          githubRepo: 'example/kukan',
          sites: [site],
          ...extra,
        },
      },
      connectionArn: `arn:aws:codeconnections:${TEST_REGION}:${TEST_ACCOUNT}:connection/x`,
      credentialsAccount: TEST_ACCOUNT,
    }).built[0]

  it('rejects multi-site environments that need the global stack', () => {
    expect(() => pipelineStack({ name: 'main' })).toThrow(
      /pipeline mode cannot create the us-east-1 ACM certificate \/ WAF/
    )
  })

  it('gives a cross-account target CMK-encrypted artifacts, and a same-account one none', () => {
    // Building the pipeline synthesizes its stages; nothing here asserts on the
    // Lambda bundles, and skipping them is ~400 ms of esbuild per app
    const keys = (targetAccount: string) =>
      Template.fromStack(
        pipelineStack(
          { name: 'main', enableWaf: false },
          targetAccount,
          testApp({ 'aws:cdk:bundling-stacks': [] })
        )
      )
    keys(OTHER_ACCOUNT).resourceCountIs('AWS::KMS::Key', 1)
    keys(TEST_ACCOUNT).resourceCountIs('AWS::KMS::Key', 0)
  })

  /** A site Web Functions can serve in pipeline mode: its own domain and certificate. */
  const WEB_FUNCTION_SITE: SiteConfig = {
    name: 'main',
    enableWaf: false,
    domainName: 'catalog.example.jp',
    certificateArn: `arn:aws:acm:us-east-1:${TEST_ACCOUNT}:certificate/x`,
  }

  const notifications = (extra: Partial<EnvironmentConfig> = {}) =>
    Template.fromStack(
      pipelineStack(
        { name: 'main', enableWaf: false },
        TEST_ACCOUNT,
        testApp({ 'aws:cdk:bundling-stacks': [] }),
        extra
      )
    )

  /** Image, environment type and size of the CodeBuild projects that publish the Docker assets. */
  const dockerAssetBuilds = (extra: Partial<EnvironmentConfig> = {}) =>
    Object.entries(notifications(extra).findResources('AWS::CodeBuild::Project'))
      .filter(([id]) => id.includes('DockerAsset'))
      .map(([, project]) => {
        const { Image, Type, ComputeType } = (
          project.Properties as { Environment: Record<string, unknown> }
        ).Environment
        return { Image, Type, ComputeType }
      })

  it('publishes the images on a CodeBuild of the same architecture as the tasks', () => {
    const arm = {
      Image: 'aws/codebuild/amazonlinux-aarch64-standard:3.0',
      Type: 'ARM_CONTAINER',
      ComputeType: 'BUILD_GENERAL1_MEDIUM',
    }
    expect(dockerAssetBuilds()).toEqual([arm, arm])
    const x86 = {
      Image: 'aws/codebuild/standard:7.0',
      Type: 'LINUX_CONTAINER',
      ComputeType: 'BUILD_GENERAL1_MEDIUM',
    }
    expect(dockerAssetBuilds({ cpuArchitecture: 'x86_64' })).toEqual([x86, x86])
  })

  /** The synth step's CodeBuild project: its environment, cache and build spec. */
  const synthBuild = (extra: Partial<EnvironmentConfig> = {}) => {
    const template = notifications(extra)
    const [project] = Object.values(template.findResources('AWS::CodeBuild::Project'))
      .map(
        (p) =>
          p.Properties as {
            Environment: Record<string, unknown>
            Source: { BuildSpec: string }
            Cache?: { Type: string; Location: unknown }
          }
      )
      .filter((p) => p.Source.BuildSpec.includes('cdk synth'))
    const { Image, Type, ComputeType, PrivilegedMode } = project.Environment
    return {
      template,
      environment: { Image, Type, ComputeType, PrivilegedMode },
      cache: project.Cache,
      buildSpec: JSON.parse(project.Source.BuildSpec) as {
        phases: { build: { commands: string[] } }
        cache?: { paths: string[] }
      },
    }
  }

  it('synthesizes on ARM with Docker before any switch to Web Functions (ADR-068)', () => {
    const arm = {
      Image: 'aws/codebuild/amazonlinux-aarch64-standard:3.0',
      Type: 'ARM_CONTAINER',
      ComputeType: 'BUILD_GENERAL1_MEDIUM',
      PrivilegedMode: true,
    }
    // The commit that switches is synthesized by the project as it was, so a
    // Fargate environment's synth is ready for the zip already
    expect(synthBuild().environment).toEqual(arm)
    // Larger with Web Functions, to build several brands at once
    expect(
      synthBuild({ webCompute: 'web-function', sites: [WEB_FUNCTION_SITE] }).environment
    ).toEqual({ ...arm, ComputeType: 'BUILD_GENERAL1_LARGE' })
    // x86_64 (no ARM CodeBuild) keeps the default synth until it switches
    expect(synthBuild({ cpuArchitecture: 'x86_64' }).environment.PrivilegedMode).toBeFalsy()
  })

  it("keeps a Web Function environment's staged assets from one synth to the next", () => {
    const web = synthBuild({ webCompute: 'web-function', sites: [WEB_FUNCTION_SITE] })
    // A bucket of its own, which forgets a cache no synth has read for a week
    expect(web.cache?.Type).toBe('S3')
    const [bucket] = Object.keys(
      web.template.findResources('AWS::S3::Bucket', {
        Properties: {
          LifecycleConfiguration: {
            Rules: [Match.objectLike({ ExpirationInDays: 7, Status: 'Enabled' })],
          },
        },
      })
    )
    expect(JSON.stringify(web.cache?.Location)).toContain(bucket)
    expect(web.buildSpec.cache?.paths).toEqual(['infra/.synth-cache/**/*'])
    // Put back before the synth, saved after it only if it passed
    const { commands } = web.buildSpec.phases.build
    expect(commands.at(-3)).toBe('npx tsx infra/bin/synth-cache.ts restore infra/cdk.out')
    expect(commands.at(-2)).toMatch(/cdk synth/)
    expect(commands.at(-1)).toBe('npx tsx bin/synth-cache.ts save cdk.out')

    // The rest bundle in seconds: nothing to keep
    const fargate = synthBuild()
    expect(fargate.cache).toEqual({ Type: 'NO_CACHE' })
    expect(fargate.buildSpec.cache).toBeUndefined()
    expect(fargate.buildSpec.phases.build.commands.join('\n')).not.toContain('synth-cache')
  })

  /** The rendered pipeline's stages, by name, and its CloudFormation actions that read an artifact. */
  const pipelineStages = (extra: Partial<EnvironmentConfig> = {}) => {
    type Action = {
      Name: string
      ActionTypeId: { Provider: string }
      InputArtifacts?: { Name: string }[]
      OutputArtifacts?: { Name: string }[]
      Configuration?: Record<string, unknown>
    }
    const [pipeline] = Object.values(
      notifications(extra).findResources('AWS::CodePipeline::Pipeline')
    ).map((p) => p.Properties as { Stages: { Name: string; Actions: Action[] }[] })
    const actions = pipeline.Stages.flatMap((s) => s.Actions)
    const deploys = actions.filter(
      (a) => a.ActionTypeId.Provider === 'CloudFormation' && a.InputArtifacts
    )
    expect(deploys.length).toBeGreaterThan(0)
    return { stages: pipeline.Stages, actions, deploys }
  }

  it('hands CloudFormation the synth output without the assets', () => {
    for (const extra of [{}, { webCompute: 'web-function' as const, sites: [WEB_FUNCTION_SITE] }]) {
      const { stages, actions, deploys } = pipelineStages(extra)
      // Beside the asset publishers, so it adds no stage; every deploy comes after
      expect(stages.map((s) => s.Name)).toEqual([
        'Source',
        'Build',
        'UpdatePipeline',
        'Assets',
        'Dev',
      ])
      const strip = actions.find((a) => a.Name === 'StripAssets')
      expect(stages[3].Actions).toContain(strip)
      expect(strip?.InputArtifacts).toEqual([{ Name: 'Synth_Output' }])
      expect(strip?.OutputArtifacts).toEqual([{ Name: 'Synth_Output_Templates' }])
      for (const action of deploys) {
        expect(action.InputArtifacts).toEqual([{ Name: 'Synth_Output_Templates' }])
        expect(action.Configuration?.TemplatePath).toMatch(/^Synth_Output_Templates::assembly-/)
        expect(action.Configuration?.TemplateConfiguration).toMatch(
          /^Synth_Output_Templates::assembly-/
        )
      }
    }
  })

  it('creates no notification resources unless the environment asks for them', () => {
    for (const template of [notifications(), notifications({ deployNotification: false })]) {
      template.resourceCountIs('AWS::CodeStarNotifications::NotificationRule', 0)
      template.resourceCountIs('AWS::SNS::Topic', 0)
      template.resourceCountIs('AWS::SecretsManager::Secret', 0)
    }
  })

  it('reports both outcomes to a secret the operator fills in afterwards', () => {
    const template = notifications({ deployNotification: true })
    template.hasResourceProperties('AWS::CodeStarNotifications::NotificationRule', {
      EventTypeIds: [
        'codepipeline-pipeline-pipeline-execution-succeeded',
        'codepipeline-pipeline-pipeline-execution-failed',
      ],
      DetailType: 'FULL',
    })
    // Generated, not declared: a declared value would be written back over the
    // real webhook on the next deploy
    template.hasResourceProperties('AWS::SecretsManager::Secret', {
      GenerateSecretString: { PasswordLength: 32 },
    })
    template.resourceCountIs('AWS::SNS::Topic', 1)
    // The version of the commit the pipeline built, read at synth
    const { version } = JSON.parse(
      readFileSync(fileURLToPath(new URL('../../../package.json', import.meta.url)), 'utf-8')
    ) as { version: string }
    template.hasResourceProperties('AWS::Lambda::Function', {
      Environment: { Variables: Match.objectLike({ KUKAN_VERSION: version }) },
    })
    // The handler reads its own pipeline's executions, by that pipeline's reference
    const [pipelineId] = Object.keys(template.findResources('AWS::CodePipeline::Pipeline'))
    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: Match.arrayWith(['codepipeline:GetPipelineExecution']),
            Resource: Match.objectLike({
              'Fn::Join': Match.arrayWith([Match.arrayWith([{ Ref: pipelineId }])]),
            }),
          }),
        ]),
      },
    })
  })
})

describe('per-site Bedrock (ADR-040 suggestions / ADR-053 abstracts)', () => {
  const stage = synthStage({
    scale: 'small',
    enableOpenSearch: false,
    deployConcurrency: 1,
    bedrock: { completionModels: [NOVA, SONNET], summaryModel: SONNET },
    sites: [
      { name: 'citya', enableWaf: false },
      // Abstracts off here only — the suggestion allow-list stays
      { name: 'cityb', enableWaf: false, bedrock: { summaryModel: undefined } },
      { name: 'cityc', enableWaf: false, bedrock: false },
    ],
  })
  const [siteA, siteB, siteC] = ['Citya', 'Cityb', 'Cityc'].map((name) =>
    stackTemplate(stage, `KukanSiteStack${name}`)
  )

  /** Task-role policies granting Bedrock InvokeModel, as searchable JSON. */
  const invokePolicies = (template: Template): string[] =>
    Object.values(template.findResources('AWS::IAM::Policy'))
      .map((policy) => JSON.stringify(policy))
      .filter((policy) => policy.includes('bedrock:InvokeModel'))

  it('names the abstract model in both services — the worker writes them, the web bulk-generates', () => {
    const { Web, Worker } = containerEnvs(siteA)
    for (const env of [Web, Worker]) {
      expect(env.AI_COMPLETION_MODELS).toBe(`${NOVA},${SONNET}`)
      expect(env.AI_SUMMARY_MODEL).toBe(SONNET)
    }
    // Both task roles can invoke it — an env var the IAM policy does not cover
    // would fail at the first abstract instead of at synth
    const granted = invokePolicies(siteA).filter((policy) => policy.includes(SONNET))
    expect(granted).toHaveLength(2)
  })

  it('takes the site override — abstracts off for one site, AI off for another', () => {
    const cityb = containerEnvs(siteB)
    expect(cityb.Web.AI_COMPLETION_MODELS).toBe(`${NOVA},${SONNET}`)
    expect(cityb.Web).not.toHaveProperty('AI_SUMMARY_MODEL')
    // The worker generates no text here, so it is granted no generation models
    expect(cityb.Worker).not.toHaveProperty('AI_COMPLETION_MODELS')
    expect(invokePolicies(siteB).filter((policy) => policy.includes(SONNET))).toHaveLength(1)

    for (const env of Object.values(containerEnvs(siteC))) {
      expect(env.AI_TYPE).toBe('none')
      expect(env).not.toHaveProperty('AI_COMPLETION_MODELS')
    }
    expect(invokePolicies(siteC)).toHaveLength(0)
  })
})

describe('validateSites', () => {
  // Serial keeps the budget arithmetic below at one site's new tasks; the
  // wave (deployConcurrency) cases are covered separately
  const base = { account: TEST_ACCOUNT, deployConcurrency: 1 }
  const messages = (env: EnvironmentConfig) =>
    validateSites(env)
      .map((w) => w.message)
      .join('\n')
  // Explicit priorities: with many sites the derived hash can collide, which is
  // its own (tested) error and would mask the one under test
  const sitesOf = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      name: `s${i + 1}`,
      enableWaf: false,
      albPriority: i + 1,
    }))

  it('rejects an empty sites array (it would silently deploy the single-site shape)', () => {
    expect(() => validateSites({ postgresVersion: '16', ...base, sites: [] })).toThrow(
      /declared but empty/
    )
    // The stage runs the check before choosing a shape
    expect(() => synthStage({ sites: [] })).toThrow(/declared but empty/)
  })

  it('rejects invalid names, duplicates, and the reserved name', () => {
    expect(() =>
      validateSites({ postgresVersion: '16', ...base, sites: [{ name: 'City-A' }] })
    ).toThrow(/must match/)
    expect(() =>
      validateSites({
        postgresVersion: '16',
        ...base,
        sites: [{ name: 'a1', enableWaf: false }, { name: 'a1' }],
      })
    ).toThrow(/Duplicate/)
    expect(() =>
      validateSites({ postgresVersion: '16', ...base, sites: [{ name: 'shared' }] })
    ).toThrow(/reserved/)
  })

  it('requires the hosted zone when the certificate is to be auto-created', () => {
    expect(() =>
      validateSites({
        postgresVersion: '16',
        ...base,
        sites: [{ name: 'citya', domainName: 'a.example.jp' }],
      })
    ).toThrow(/hostedZone/)
    // Hosted zone present → the global stack creates the cert; ARN → nothing to create
    expect(
      validateSites({
        postgresVersion: '16',
        ...base,
        sites: [
          {
            name: 'citya',
            domainName: 'a.example.jp',
            hostedZoneId: 'Z0000000000000000000',
            hostedZoneName: 'example.jp',
            enableWaf: false,
          },
        ],
      })
    ).toEqual([])
    // Missing webAclArn is fine too — the global stack creates a shared ACL
    expect(validateSites({ postgresVersion: '16', ...base, sites: [{ name: 'citya' }] })).toEqual(
      []
    )
  })

  it("rejects waf on a site entry — the WebACL, and so its rules, are the environment's", () => {
    expect(() =>
      validateSites({
        postgresVersion: '16',
        ...base,
        sites: [{ name: 'citya', waf: { rateLimit: { mode: 'block' } } } as SiteConfig],
      })
    ).toThrow(/Site "citya" sets waf.*declare waf on the environment entry/)
  })

  it('rejects blank cert/WAF ARNs (missing for needsGlobalStack, supplied for wiring)', () => {
    expect(() =>
      validateSites({
        postgresVersion: '16',
        ...base,
        sites: [{ name: 'citya', certificateArn: ' ' }],
      })
    ).toThrow(/blank certificateArn/)
    expect(() =>
      validateSites({ postgresVersion: '16', ...base, sites: [{ name: 'citya', webAclArn: '' }] })
    ).toThrow(/blank webAclArn/)
  })

  it('counts deployConcurrency sites of rolling-update doubling in the budget', () => {
    // medium: 60 per site at max scale, 15 new-task connections per rolling site
    // (minSize 1 × webMax 10 + minTasks 1 × workerMax 5), maxAcu 2 → 400. 6 sites
    // steady 360: serial (+15) warns, four at a time (+60) exceeds the limit —
    // and names the most that fit: two (360 + 30)
    expect(
      messages({ postgresVersion: '16', ...base, scale: 'medium', sites: sitesOf(6) })
    ).toMatch(/375 — steady 360 \+ 1 site's rolling update 15/)
    expect(() =>
      validateSites({
        postgresVersion: '16',
        ...base,
        deployConcurrency: 4,
        scale: 'medium',
        sites: sitesOf(6),
      })
    ).toThrow(
      /420 — steady 360 \+ 4 sites' rolling update 60.*set deployConcurrency: 2 \(4 sites roll/
    )
    // Past the 70% line with one site rolling (300 + 15 > 280): no deployConcurrency
    // clears that warning, so none is offered
    const pastWithOne = messages({
      postgresVersion: '16',
      ...base,
      deployConcurrency: 4,
      scale: 'medium',
      sites: sitesOf(5),
    })
    expect(pastWithOne).toMatch(/360 — steady 300 \+ 4 sites' rolling update 60\) exceed 70%/)
    expect(pastWithOne).not.toContain('deployConcurrency')
    expect(() =>
      validateSites({
        postgresVersion: '16',
        account: TEST_ACCOUNT,
        deployConcurrency: 0,
        sites: sitesOf(1),
      })
    ).toThrow(/deployConcurrency must be an integer of 1 or more/)
    expect(() =>
      validateSites({ postgresVersion: '16', account: TEST_ACCOUNT, deployConcurrency: 2 })
    ).toThrow(/multi-site environments only/)
  })

  it('counts at most sites.length - 1 rolling sites (the canary deploys alone)', () => {
    // small: 20 per site + 10 per rolling site on db.t4g.micro (112). 3 sites with
    // K=8: only 2 can roll after the canary → 60 + 20 = 80, under the limit
    const wide = messages({
      postgresVersion: '16',
      ...base,
      deployConcurrency: 8,
      sites: sitesOf(3),
    })
    expect(wide).toMatch(/80 — steady 60 \+ 2 sites' rolling update 20/)
    // 2 sites: the canary, then one — never two at once, whatever K says
    expect(() =>
      validateSites({
        postgresVersion: '16',
        ...base,
        deployConcurrency: 2,
        overrides: { dbPool: { webMax: 40 } },
        sites: sitesOf(2),
      })
    ).toThrow(/1 site's rolling update 45/)
  })

  it('estimates RDS max_connections from the instance class memory', () => {
    // small preset: 20 per site + 10 for the rolling one; 6 sites need 130 — over
    // db.t4g.micro's 112, under db.t4g.small's 225 without a warning (70% is 157)
    expect(() => validateSites({ postgresVersion: '16', ...base, sites: sitesOf(6) })).toThrow(
      /exceed the estimated max_connections \(112\).*db\.t4g\.micro allows only ~112/
    )
    expect(
      messages({
        postgresVersion: '16',
        ...base,
        overrides: { db: { instanceClass: 'db.t4g.small' } },
        sites: sitesOf(6),
      })
    ).not.toContain('max_connections')
  })

  it("only warns of a connection budget over max_connections under connectionBudget: 'warn'", () => {
    // The same 6 small sites that fail above (130 over db.t4g.micro's 112)
    const over = validateSites({
      postgresVersion: '16',
      ...base,
      connectionBudget: 'warn',
      sites: sitesOf(6),
    })
    const budget = over.filter((w) => w.key.startsWith('kukan:site-connection-budget'))
    expect(budget).toHaveLength(1)
    // A key of its own, so acknowledging the 70% warning never silences it
    expect(budget[0].key).toBe('kukan:site-connection-budget-exceeded')
    expect(budget[0].message).toMatch(
      /130 .*exceed the estimated max_connections \(112\).*connectionBudget: 'warn' lets this deploy/
    )
    // Explicit 'error' is the default
    expect(() =>
      validateSites({
        postgresVersion: '16',
        ...base,
        connectionBudget: 'error',
        sites: sitesOf(6),
      })
    ).toThrow(/exceed the estimated max_connections \(112\)/)
    // Between 70% and 100%, 'warn' changes nothing: the one 70% warning stays
    const between = (connectionBudget?: 'warn') =>
      validateSites({ postgresVersion: '16', ...base, connectionBudget, sites: sitesOf(4) })
        .filter((w) => w.key.startsWith('kukan:site-connection-budget'))
        .map((w) => w.message)
    expect(between('warn')).toEqual(between())
    expect(between()).toEqual([expect.stringMatching(/exceed 70% of the estimated/)])
    expect(() =>
      validateSites({
        postgresVersion: '16',
        ...base,
        connectionBudget: 'ignore' as 'warn',
        sites: sitesOf(1),
      })
    ).toThrow(/connectionBudget must be 'error' or 'warn'/)
    expect(() =>
      validateSites({ postgresVersion: '16', account: TEST_ACCOUNT, connectionBudget: 'warn' })
    ).toThrow(/connectionBudget applies to multi-site environments only/)
  })

  it('caps sites per environment at the VPC-origin association quota (ADR-049)', () => {
    expect(() => validateSites({ postgresVersion: '16', ...base, sites: sitesOf(51) })).toThrow(
      /51 sites exceed the 50 distributions CloudFront allows on one VPC origin/
    )
    // 50 itself passes this gate (the connection budget is a separate check)
    expect(() => validateSites({ postgresVersion: '16', ...base, sites: sitesOf(50) })).not.toThrow(
      /VPC origin/
    )
  })

  it('resolves shared-ALB rule priorities stably and rejects collisions (ADR-049)', () => {
    // Pinned vector: changing the hash renumbers every deployed derived rule
    // (a ListenerRule priority update on all site stacks)
    const derived = resolveAlbPriority({ name: 'citya' })
    expect(derived).toBe(46313)
    expect(derived).toBeGreaterThanOrEqual(DERIVED_ALB_PRIORITY_MIN)
    expect(derived).toBeLessThanOrEqual(DERIVED_ALB_PRIORITY_MAX)
    expect(resolveAlbPriority({ name: 'citya', albPriority: 7 })).toBe(7)
    // Explicit values live below the derived band, so the two can never collide
    for (const albPriority of [0, 1.5, DERIVED_ALB_PRIORITY_MIN]) {
      expect(() =>
        validateSites({ postgresVersion: '16', ...base, sites: [{ name: 'citya', albPriority }] })
      ).toThrow(/albPriority must be an integer in 1–999/)
    }
    expect(
      validateSites({
        postgresVersion: '16',
        ...base,
        enableOpenSearch: false,
        sites: [
          { name: 'citya', albPriority: 1 },
          { name: 'cityb', enableWaf: false },
        ],
      })
    ).toEqual([])
    // Two names hashing alike collide; the message points at the site being added
    let twin = ''
    for (let i = 0; twin === ''; i++) {
      const candidate = `x${i.toString(36)}`
      if (resolveAlbPriority({ name: candidate }) === derived) twin = candidate
    }
    expect(() =>
      validateSites({
        postgresVersion: '16',
        ...base,
        sites: [{ name: 'citya' }, { name: twin, enableWaf: false }],
      })
    ).toThrow(/same shared-ALB listener rule priority 46313 .* on the site you are adding/)
    expect(
      validateSites({
        postgresVersion: '16',
        ...base,
        enableOpenSearch: false,
        sites: [{ name: 'citya' }, { name: twin, albPriority: 2, enableWaf: false }],
      })
    ).toEqual([])
  })

  it('warns about a burstable shared OpenSearch from the second site on', () => {
    const sites = [
      { name: 'citya', enableWaf: false },
      { name: 'cityb', enableWaf: false },
    ]
    expect(messages({ postgresVersion: '16', ...base, sites })).toContain('t3.small.search')
    expect(validateSites({ postgresVersion: '16', ...base, sites: [sites[0]] })).toEqual([])
    expect(
      validateSites({ postgresVersion: '16', ...base, enableOpenSearch: false, sites })
    ).toEqual([])
    expect(validateSites({ postgresVersion: '16', ...base, scale: 'medium', sites })).toEqual([])
  })

  it('warns when the sites need more CloudFront policies than the default quota', () => {
    const warnings = (count: number, webCompute?: EnvironmentConfig['webCompute']) =>
      validateSites({
        postgresVersion: '16',
        ...base,
        webCompute,
        connectionBudget: 'warn',
        sites: Array.from({ length: count }, (_, i) => ({ name: `s${i + 1}`, albPriority: i + 1 })),
      })
        .filter((w) => w.key === 'kukan:cloudfront-policy-quota')
        .map((w) => w.message)
    expect(warnings(6)).toEqual([])
    expect(warnings(6, 'web-function')).toEqual([])
    expect(warnings(7)).toEqual([
      expect.stringContaining('7 sites create 21 CloudFront cache policies, over'),
    ])
    expect(warnings(7, 'web-function')).toEqual([
      expect.stringContaining(
        '21 CloudFront cache policies and 21 CloudFront response headers policies'
      ),
    ])
  })

  it('puts its warnings where synth shows them, on a stack', () => {
    const stage = synthStage({ ...MULTI_SITE, scale: 'small' })
    const shared = stage.node.findChild('KukanSharedStack') as cdk.Stack
    Annotations.fromStack(shared).hasWarning(
      '*',
      Match.stringLikeRegexp('Sites share one OpenSearch domain')
    )
  })

  it('enforces the shared-database connection budget', () => {
    // medium preset: 60 worst-case connections per site (10×5 web + 5×2
    // worker), plus one site's rolling update (+15); maxACU 2 → 400 estimated
    // max_connections (documented-anchor interpolation), 70% = 280
    expect(() =>
      validateSites({ postgresVersion: '16', ...base, scale: 'medium', sites: sitesOf(8) })
    ).toThrow(/495.*exceed the estimated max_connections \(400\)/)

    // large preset (250 worst-case/site, 60 rolling): the raw memory formula
    // said ~1802 and would let six sites and a smaller seventh (1710) pass with
    // a warning — the AWS-documented 8-ACU value is 1669, so this must fail
    const smallerSeventh = { ...sitesOf(7)[6], overrides: { dbPool: { webMax: 10 } } }
    expect(() =>
      validateSites({
        postgresVersion: '16',
        ...base,
        scale: 'large',
        sites: [...sitesOf(6), smallerSeventh],
      })
    ).toThrow(/1710.*exceed the estimated max_connections \(1669\)/)

    // PostgreSQL caps max_connections at 2,000 when minACU is 0 or 0.5.
    // 34 sites (2,055 required) fit the uncapped 16-ACU estimate (3,360) —
    // only minAcu needs to change
    expect(() =>
      validateSites({
        postgresVersion: '16',
        ...base,
        scale: 'medium',
        overrides: { db: { maxAcu: 16 } },
        sites: sitesOf(34),
      })
    ).toThrow(/2055.*\(2000\).*raise db\.minAcu to 1 or higher(?!.*AND db\.maxAcu)/)

    // Boundary: 34 sites on maxAcu 8 need 2,055 — above the uncapped 8-ACU
    // estimate (1,669) AND above the 2,000 minACU cap, so raising maxAcu
    // alone would just hit the cap: both knobs must move
    expect(() =>
      validateSites({
        postgresVersion: '16',
        ...base,
        scale: 'medium',
        overrides: { db: { maxAcu: 8 } },
        sites: sitesOf(34),
      })
    ).toThrow(/raise db\.minAcu to 1 or higher.*AND db\.maxAcu/)

    // The higher bands need more than 50 sites' worth of connections at the
    // preset pools, and 50 is the per-environment site cap (VPC origin quota) —
    // so widen the web pool to 20 (110 worst-case per site) instead
    const wide = { dbPool: { webMax: 20 } }

    // Boundary: 33 wide sites on maxAcu 16 need 3,655 — uncapping via minAcu is
    // not enough (16 ACU tops out at 3,360), so both knobs must move
    expect(() =>
      validateSites({
        postgresVersion: '16',
        ...base,
        scale: 'medium',
        overrides: { ...wide, db: { maxAcu: 16 } },
        sites: sitesOf(33),
      })
    ).toThrow(/AND db\.maxAcu \(the current maxAcu tops out at 3360 connections\)/)

    // Beyond the Aurora PostgreSQL absolute ceiling (5,000) no ACU setting
    // helps — the remedy must not suggest one (46 wide sites need 5,085)
    const overCeiling = () =>
      validateSites({
        postgresVersion: '16',
        ...base,
        scale: 'medium',
        overrides: { ...wide, db: { minAcu: 1, maxAcu: 32 } },
        sites: sitesOf(46),
      })
    expect(overCeiling).toThrow(/Aurora PostgreSQL tops out at 5000/)
    expect(overCeiling).toThrow(/split the sites/)
    try {
      overCeiling()
      expect.unreachable()
    } catch (error) {
      expect((error as Error).message).not.toMatch(/raise db\.(min|max)Acu/)
    }

    // 7 sites: steady 420 + rolling 15 = 435 > 400
    expect(() =>
      validateSites({ postgresVersion: '16', ...base, scale: 'medium', sites: sitesOf(7) })
    ).toThrow(/435 — steady 420 \+ 1 site's rolling update 15/)

    expect(
      messages({ postgresVersion: '16', ...base, scale: 'medium', sites: sitesOf(5) })
    ).toContain('exceed 70%')

    // Warning advice targets ceil(worstCase / 0.7), not the hard limit:
    // 26 sites need 1,575/2,000 (capped) — clearing 70% needs 2,250, which the
    // 0.5-minACU cap blocks regardless of maxAcu → advise minAcu, not maxAcu
    const cappedWarning = messages({
      postgresVersion: '16',
      ...base,
      scale: 'medium',
      overrides: { db: { maxAcu: 16 } },
      sites: sitesOf(26),
    })
    expect(cappedWarning).toContain('raise db.minAcu to 1 or higher')
    expect(cappedWarning).not.toMatch(/AND db\.maxAcu/)

    // 40 wide sites need 4,425/5,000 — clearing 70% needs 6,322, beyond the
    // Aurora absolute ceiling → no ACU advice at all
    const ceilingWarning = messages({
      postgresVersion: '16',
      ...base,
      scale: 'medium',
      overrides: { ...wide, db: { minAcu: 1, maxAcu: 32 } },
      sites: sitesOf(40),
    })
    expect(ceilingWarning).toContain('Aurora PostgreSQL tops out at 5000')
    expect(ceilingWarning).not.toMatch(/raise db\.(min|max)Acu/)

    expect(
      validateSites({ postgresVersion: '16', ...base, scale: 'medium', sites: sitesOf(2) })
    ).toEqual([])

    // Site-level pool overrides relax the budget
    expect(
      validateSites({
        postgresVersion: '16',
        ...base,
        scale: 'medium',
        sites: sitesOf(8).map((s) => ({
          ...s,
          overrides: { dbPool: { webMax: 5 }, web: { maxSize: 2 } },
        })),
      }).filter((w) => w.key.startsWith('kukan:site-connection-budget'))
    ).toEqual([])
  })

  it('rejects site-scoped fields on the environment entry and per-site AWS Backup', () => {
    expect(() =>
      validateSites({
        postgresVersion: '16',
        ...base,
        domainName: 'x.example.jp',
        sites: [{ name: 'citya' }],
      })
    ).toThrow(/domainName per site/)
    // Security gates must never be silently discarded
    expect(() =>
      validateSites({
        postgresVersion: '16',
        ...base,
        allowedIpRanges: ['203.0.113.0/24'],
        basicAuth: { username: 'u', password: 'p' },
        sites: [{ name: 'citya', enableWaf: false }],
      })
    ).toThrow(/allowedIpRanges\/basicAuth per site/)
    expect(() =>
      validateSites({
        postgresVersion: '16',
        ...base,
        enableWaf: false,
        sites: [{ name: 'citya', enableWaf: false }],
      })
    ).toThrow(/enableWaf per site/)
    // overrides stays allowed at env level (deep-merged under site overrides)
    expect(
      validateSites({
        postgresVersion: '16',
        ...base,
        overrides: { dbPool: { webMax: 5 } },
        sites: [{ name: 'citya', enableWaf: false }],
      })
    ).toEqual([])
    // Untypeable via SiteConfig (tsx strips types, so the runtime gate matters)
    const forcedOverride = (overrides: object): SiteConfig['overrides'] =>
      overrides as SiteConfig['overrides']
    const withOverrides = (overrides: object): EnvironmentConfig => ({
      postgresVersion: '16',
      ...base,
      sites: [{ name: 'citya', enableWaf: false, overrides: forcedOverride(overrides) }],
    })
    expect(() => validateSites(withOverrides({ backup: { awsBackup: false } }))).toThrow(
      /awsBackup/
    )
    expect(() => validateSites(withOverrides({ backup: { dbBackupRetentionDays: 35 } }))).toThrow(
      /dbBackupRetentionDays/
    )
    // Shared-box sections would be silently ignored by the shared stacks while
    // still skewing the connection budget — allow-list, not deny-list
    expect(() => validateSites(withOverrides({ db: { maxAcu: 16 } }))).toThrow(
      /must not override db/
    )
    expect(() => validateSites(withOverrides({ opensearch: { instanceCount: 2 } }))).toThrow(
      /must not override opensearch/
    )
    // Its port is opened in the shared security groups, not per site
    expect(() => validateSites(withOverrides({ worker: { healthPort: 9090 } }))).toThrow(
      /must not override worker\.healthPort/
    )
    expect(() => validateSites(withOverrides({ worker: { memory: 2048 } }))).not.toThrow()
  })

  it('merges per-site Bedrock onto the environment, and rejects it where AI is off', () => {
    const app = new cdk.App()
    const env: EnvironmentConfig = {
      postgresVersion: '16',
      ...base,
      bedrock: { completionModels: [NOVA, SONNET], summaryModel: SONNET },
    }
    const site = (over: SiteConfig['bedrock'], name = 'citya') =>
      resolveSiteConfig(app, env, { name, enableWaf: false, bedrock: over }).bedrock
    expect(site(undefined)?.summaryModel).toBe(SONNET)
    expect(site({ summaryModel: NOVA })?.summaryModel).toBe(NOVA)
    // Explicitly none for this site; the allow-list it merged onto survives
    expect(site({ summaryModel: undefined })?.summaryModel).toBeUndefined()
    expect(site({ summaryModel: undefined })?.completionModels).toEqual([NOVA, SONNET])
    expect(site(false)).toBeUndefined()
    // Nothing to adjust: the environment declares no allow-list to override
    expect(() =>
      validateSites({
        postgresVersion: '16',
        ...base,
        bedrock: false,
        sites: [{ name: 'citya', enableWaf: false, bedrock: { summaryModel: SONNET } }],
      })
    ).toThrow(/bedrock: false/)
  })

  it('rejects an abstract model outside the completion allow-list (that list is the IAM grant)', () => {
    const app = new cdk.App()
    expect(() =>
      resolveSiteConfig(
        app,
        {
          postgresVersion: '16',
          ...base,
          bedrock: { completionModels: [NOVA], summaryModel: SONNET },
        },
        { name: 'citya', enableWaf: false }
      )
    ).toThrow(/is not in bedrock\.completionModels/)
    // Including when the site is what puts it out of range
    expect(() =>
      resolveSiteConfig(
        app,
        {
          postgresVersion: '16',
          ...base,
          bedrock: { completionModels: [NOVA, SONNET], summaryModel: SONNET },
        },
        { name: 'citya', enableWaf: false, bedrock: { completionModels: [NOVA] } }
      )
    ).toThrow(/is not in bedrock\.completionModels/)
  })

  it('carries the generator meta unless the site turns it off', () => {
    const app = new cdk.App()
    const site = { name: 'citya', enableWaf: false }
    expect(resolveSiteConfig(app, { postgresVersion: '16', ...base }, site).generatorMeta).toBe(
      true
    )
    expect(
      resolveSiteConfig(app, { postgresVersion: '16', ...base }, { ...site, generatorMeta: false })
        .generatorMeta
    ).toBe(false)
  })

  it('names the site in the User-Agent only when asked', () => {
    const app = new cdk.App()
    const site = { name: 'citya', enableWaf: false }
    expect(
      resolveSiteConfig(app, { postgresVersion: '16', ...base }, site).nameSiteInUserAgent
    ).toBe(false)
    expect(
      resolveSiteConfig(
        app,
        { postgresVersion: '16', ...base },
        { ...site, nameSiteInUserAgent: true }
      ).nameSiteInUserAgent
    ).toBe(true)
  })

  it('refuses to name an edge-gated site in the User-Agent, at synth', () => {
    const app = new cdk.App()
    for (const gate of [
      { allowedIpRanges: ['203.0.113.0/24'] as [string] },
      { basicAuth: { username: 'preview', password: 'preview-pass' } },
    ]) {
      expect(() =>
        resolveSiteConfig(
          app,
          { postgresVersion: '16', ...base },
          { name: 'citya', enableWaf: false, nameSiteInUserAgent: true, ...gate }
        )
      ).toThrow(/nameSiteInUserAgent is set on an edge-gated site/)
    }
  })

  it('rejects an empty IP allowlist, at synth', () => {
    const app = new cdk.App()
    expect(() =>
      resolveSiteConfig(
        app,
        { postgresVersion: '16', ...base },
        // The type refuses it as well, but the CDK app runs untyped (tsx) and the
        // local environments.ts is outside CI's typecheck, so synth checks again
        // @ts-expect-error — an empty allowlist is not a valid value
        { name: 'citya', enableWaf: false, allowedIpRanges: [] }
      )
    ).toThrow(/allowedIpRanges is empty/)
  })

  it('rejects a time zone Intl does not know, at synth', () => {
    const app = new cdk.App()
    expect(() =>
      resolveSiteConfig(
        app,
        { postgresVersion: '16', ...base },
        { name: 'citya', enableWaf: false, timeZone: 'Asia/Tokio' }
      )
    ).toThrow(/is not an IANA time zone name/)
    const ok = resolveSiteConfig(
      app,
      { postgresVersion: '16', ...base },
      { name: 'citya', enableWaf: false, timeZone: 'Asia/Tokyo' }
    )
    expect(ok.timeZone).toBe('Asia/Tokyo')
  })

  it.each(['trashRetentionDays', 'signInLogRetentionDays', 'auditLogRetentionDays'])(
    'rejects a negative %s, at synth',
    (key) => {
      expect(() =>
        resolveSiteConfig(
          new cdk.App(),
          { postgresVersion: '16', ...base },
          { name: 'citya', enableWaf: false, [key]: -1 }
        )
      ).toThrow(new RegExp(key))
    }
  )

  it('ignores site-scoped CLI context when resolving a site (no cross-site stamping)', () => {
    const app = new cdk.App({
      context: { domainName: 'ctx.example.jp', bucketName: 'ctx-bucket', enableWaf: false },
    })
    const config = resolveSiteConfig(
      app,
      { postgresVersion: '16', ...base },
      { name: 'citya', enableWaf: false }
    )
    expect(config.domainName).toBeUndefined()
    expect(config.bucketName).toBeUndefined()
    // Shared-box context (scale/dbEngine/enableOpenSearch) still applies
    const scaled = resolveSiteConfig(
      new cdk.App({ context: { scale: 'medium' } }),
      { postgresVersion: '16', ...base },
      { name: 'citya', enableWaf: false }
    )
    expect(scaled.scale).toBe('medium')
  })
})

describe('RDS instance class', () => {
  const shared = (env: Partial<EnvironmentConfig> = {}) =>
    stackTemplate(
      synthStage({ scale: 'small', sites: [{ name: 'aa', enableWaf: false }], ...env }),
      'KukanSharedStack'
    )

  it('creates the instance in the configured class, defaulting to the small preset', () => {
    shared().hasResourceProperties('AWS::RDS::DBInstance', {
      DBInstanceClass: RDS_DEFAULT_INSTANCE_CLASS,
    })
    shared({ overrides: { db: { instanceClass: 'db.t4g.small' } } }).hasResourceProperties(
      'AWS::RDS::DBInstance',
      { DBInstanceClass: 'db.t4g.small' }
    )
    // medium/large presets carry no class — the rds engine falls back to the small one
    shared({ scale: 'medium', dbEngine: 'rds' }).hasResourceProperties('AWS::RDS::DBInstance', {
      DBInstanceClass: RDS_DEFAULT_INSTANCE_CLASS,
    })
  })

  it('rejects classes the connection budget cannot size', () => {
    expect(() => shared({ overrides: { db: { instanceClass: 't4g.small' } } })).toThrow(
      /must look like db\./
    )
    expect(() => shared({ overrides: { db: { instanceClass: 'db.z1d.large' } } })).toThrow(
      /not a known RDS class shape/
    )
    // x generations differ in memory per size, so only the listed ones are sized
    expect(() => shared({ overrides: { db: { instanceClass: 'db.x1e.xlarge' } } })).toThrow(
      /not a known RDS class shape/
    )
  })

  it('sizes memory per family generation (x2g.large is 32 GiB, not 64)', () => {
    // large preset, 250 per site + 60 rolling: 14 sites need 3,560 of the 3,604
    // connections 32 GiB allows — a warning, and the estimate must say 3604
    const sites = Array.from({ length: 14 }, (_, i) => ({ name: `s${i + 1}`, albPriority: i + 1 }))
    const warning = validateSites({
      postgresVersion: '16',
      account: TEST_ACCOUNT,
      scale: 'large',
      dbEngine: 'rds',
      enableOpenSearch: false,
      deployConcurrency: 1,
      overrides: { db: { instanceClass: 'db.x2g.large' } },
      sites,
    })
      .map((w) => w.message)
      .join('\n')
    expect(warning).toMatch(/3560 — steady 3500 .* max_connections \(3604\)/)
    // r doubles the t/m sizes: r6g.large is 16 GiB → 1,802 connections
    expect(() =>
      validateSites({
        postgresVersion: '16',
        account: TEST_ACCOUNT,
        scale: 'large',
        dbEngine: 'rds',
        deployConcurrency: 1,
        overrides: { db: { instanceClass: 'db.r6g.large' } },
        sites,
      })
    ).toThrow(/max_connections \(1802\)/)
  })
})

describe('web on Lambda Web Functions (ADR-068)', () => {
  const WEB_FUNCTION: Omit<EnvironmentConfig, 'account'> = {
    postgresVersion: '16',
    scale: 'small',
    webCompute: 'web-function',
    sites: [
      {
        name: 'citya',
        enableWaf: false,
        domainName: 'catalog.city-a.example.jp',
        certificateArn: `arn:aws:acm:us-east-1:${TEST_ACCOUNT}:certificate/00000000-0000-0000-0000-000000000000`,
      },
    ],
  }
  // Nothing here builds the zip: that is Docker, in the pipeline's synth
  const stage = synthStage(WEB_FUNCTION, { 'aws:cdk:bundling-stacks': [] })
  const shared = stackTemplate(stage, 'KukanSharedStack')
  const site = stackTemplate(stage, 'KukanSiteStackCitya')

  /** The shared stack and one site of a variant of the environment. */
  const variant = (config: Partial<EnvironmentConfig>) => {
    const s = synthStage({ ...WEB_FUNCTION, ...config }, { 'aws:cdk:bundling-stacks': [] })
    return {
      shared: stackTemplate(s, 'KukanSharedStack'),
      site: stackTemplate(s, 'KukanSiteStackCitya'),
    }
  }

  it('matches the golden templates', () => {
    expect(normalize(shared)).toMatchSnapshot()
    expect(normalize(site)).toMatchSnapshot()
  })

  it('creates the CloudFront policies the quota warning counts', () => {
    const { cache, responseHeaders } = CLOUDFRONT_POLICIES_PER_SITE
    site.resourceCountIs('AWS::CloudFront::CachePolicy', cache['web-function'])
    site.resourceCountIs('AWS::CloudFront::ResponseHeadersPolicy', responseHeaders['web-function'])
  })

  it('gives the public subnets an IPv6 /64 each and a ::/0 route, and nothing else', () => {
    shared.resourceCountIs('AWS::EC2::VPCCidrBlock', 1)
    // As associations: on the subnet itself the block would replace a subnet
    // that every site's tasks and the shared ALB are in
    const subnets = Object.values(shared.findResources('AWS::EC2::Subnet'))
    expect(subnets.filter((s) => s.Properties.Ipv6CidrBlock)).toHaveLength(0)
    expect(subnets.filter((s) => s.Properties.AssignIpv6AddressOnCreation)).toHaveLength(0)
    shared.resourcePropertiesCountIs(
      'AWS::EC2::SubnetCidrBlock',
      { SubnetId: Match.anyValue(), Ipv6CidrBlock: Match.anyValue() },
      2
    )
    shared.resourcePropertiesCountIs(
      'AWS::EC2::Route',
      { DestinationIpv6CidrBlock: '::/0', GatewayId: Match.anyValue() },
      2
    )
  })

  it('admits the shared connector SG to the DB, OpenSearch and the worker wake port', () => {
    const ingress = Object.values(shared.findResources('AWS::EC2::SecurityGroupIngress'))
      .map((rule) => rule.Properties)
      .filter((props) => JSON.stringify(props.SourceSecurityGroupId ?? '').includes('WebConnector'))
      .map((props) => props.FromPort)
      .sort()
    expect(ingress).toEqual([443, 5432, 8080])
    shared.hasResourceProperties('AWS::SSM::Parameter', {
      Name: '/kukan/dev/shared/sg/web-connector',
    })
  })

  it('reaches Bedrock Runtime through one interface endpoint in one AZ', () => {
    const endpoints = Object.values(shared.findResources('AWS::EC2::VPCEndpoint')).filter((e) =>
      JSON.stringify(e.Properties.ServiceName).includes('bedrock-runtime')
    )
    expect(endpoints).toHaveLength(1)
    expect(endpoints[0].Properties).toMatchObject({
      VpcEndpointType: 'Interface',
      PrivateDnsEnabled: true,
    })
    expect(endpoints[0].Properties.SubnetIds).toHaveLength(1)
  })

  it('serves the static files from a bucket of their own, with the headers the web would give', () => {
    // Out of the zip, which they would take 200 MB of the 512 MB Web Functions take
    const behaviors = Object.values(site.findResources('AWS::CloudFront::Distribution'))[0]
      .Properties.DistributionConfig.CacheBehaviors as {
      PathPattern: string
      TargetOriginId: string
      ResponseHeadersPolicyId: { Ref: string }
    }[]
    const byPath = Object.fromEntries(behaviors.map((b) => [b.PathPattern, b]))
    const staticOrigin = byPath['/_next/static/*'].TargetOriginId
    expect(byPath['/vendor/ibis-office/*'].TargetOriginId).toBe(staticOrigin)
    expect(byPath['/api/*'].TargetOriginId).not.toBe(staticOrigin)
    expect(byPath['/_next/static/*'].ResponseHeadersPolicyId.Ref).toMatch(/^CDNStaticHeaders/)
    expect(byPath['/vendor/ibis-office/*'].ResponseHeadersPolicyId.Ref).toMatch(
      /^CDNIbisOfficeHeaders/
    )

    // The proxy's CSP for the directory, fixed at the deploy for the site's name
    const csp = JSON.stringify(
      Object.values(site.findResources('AWS::CloudFront::ResponseHeadersPolicy')).find((p) =>
        JSON.stringify(p).includes('ContentSecurityPolicy')
      )
    )
    expect(csp).toMatch(/sandbox allow-scripts/)
    expect(csp).toMatch(
      /script-src https:\/\/catalog\.city-a\.example\.jp\/vendor\/ibis-office\/[^/ ]+\/ /
    )

    // Uploaded before the function takes pages that name them, and never pruned
    const deployments = Object.values(site.findResources('Custom::CDKBucketDeployment'))
    expect(deployments).toHaveLength(3)
    for (const d of deployments) expect(d.Properties.Prune).toBe(false)

    // The .wasm files are compressed in the asset, so S3 has to say so; nothing else is
    const encoded = deployments.filter((d) => d.Properties.SystemMetadata['content-encoding'])
    expect(encoded).toHaveLength(1)
    expect(encoded[0].Properties.SystemMetadata).toEqual({
      'content-encoding': 'br',
      'content-type': 'application/wasm',
      'cache-control': 'public, max-age=31536000, immutable',
    })
  })

  it('runs the web as a Web Function with no ECS web service, ALB rule or target group', () => {
    site.resourceCountIs('AWS::Lambda::WebFunction', 1)
    site.resourceCountIs('AWS::ECS::Service', 1) // the worker
    site.resourceCountIs('AWS::ElasticLoadBalancingV2::ListenerRule', 0)
    site.resourceCountIs('AWS::ElasticLoadBalancingV2::TargetGroup', 0)
    site.hasResourceProperties('AWS::Lambda::WebFunctionEndpoint', {
      AuthType: 'IamAuth',
      EndpointType: 'HomeRegion',
      ScalingConfig: { MaxEnvironments: 4 },
    })
  })

  it('takes a site override of the instance cap', () => {
    const [citya] = WEB_FUNCTION.sites!
    variant({
      sites: [{ ...citya, overrides: { webFunction: { maxInstances: 6 } } }],
    }).site.hasResourceProperties('AWS::Lambda::WebFunctionEndpoint', {
      ScalingConfig: { MaxEnvironments: 6 },
    })
  })

  it('reaches the VPC through a dual-stack connector of its own, in the public subnets', () => {
    site.hasResourceProperties('AWS::Lambda::NetworkConnector', {
      Configuration: {
        VpcEgressConfiguration: Match.objectLike({
          NetworkProtocol: 'DualStack',
          AssociatedComputeResourceTypes: ['WebFunction'],
        }),
      },
    })
    site.hasResourceProperties('AWS::Lambda::WebFunctionRevision', {
      ServiceConfig: Match.objectLike({ EgressNetworkConnectorArn: Match.anyValue() }),
    })
  })

  it('names the execution role apart from the task role, as the search mapping expects', () => {
    site.hasResourceProperties('AWS::IAM::Role', { RoleName: 'kukan-dev-citya-web-fn-exec' })
    expect(taskRoleNames(site)).toEqual(['kukan-dev-citya-worker-task'])
    expect(searchSiteRoles(shared)[0].backendRoles).toEqual([
      `arn:aws:iam::${TEST_ACCOUNT}:role/kukan-dev-citya-web-task`,
      `arn:aws:iam::${TEST_ACCOUNT}:role/kukan-dev-citya-web-fn-exec`,
      `arn:aws:iam::${TEST_ACCOUNT}:role/kukan-dev-citya-worker-task`,
    ])
  })

  it('hands the secrets over as ARNs to read at startup, and the zip paths', () => {
    const revision = Object.values(site.findResources('AWS::Lambda::WebFunctionRevision'))[0]
    const variables = JSON.stringify(revision.Properties)
    for (const name of ['SECRET_ARNS', 'POSTGRES_PASSWORD', 'BETTER_AUTH_SECRET']) {
      expect(variables).toContain(name)
    }
    // The instance's own pool, not dbPool.webMax
    expect(revision.Properties.ServiceConfig.EnvironmentVariables.WEB_DB_POOL_MAX).toBe('2')
    expect(variables).toContain('/var/task/rds-ca.crt')
    expect(variables).toContain('/var/task/duckdb-extensions')
    expect(variables).toContain('apps/web/start.mjs')
  })

  it('puts CloudFront in front with OAC, and lets that distribution alone invoke', () => {
    site.hasResourceProperties('AWS::CloudFront::OriginAccessControl', {
      OriginAccessControlConfig: Match.objectLike({
        OriginAccessControlOriginType: 'lambda',
        SigningBehavior: 'always-amz-auth',
      }),
    })
    const policy = JSON.stringify(
      Object.values(site.findResources('AWS::Lambda::ResourcePolicy'))[0]
    )
    expect(policy).toContain('cloudfront.amazonaws.com')
    expect(policy).toContain('aws:SourceArn')
  })

  it('drops the shared ALB, which no site uses, and the sites read nothing of it', () => {
    shared.resourceCountIs('AWS::ElasticLoadBalancingV2::LoadBalancer', 0)
    shared.resourceCountIs('AWS::CloudFront::VpcOrigin', 0)
    const params = JSON.stringify(shared.findResources('AWS::SSM::Parameter'))
    expect(params).not.toContain('/alb/')
    expect(params).not.toContain('vpc-origin-id')
    expect(JSON.stringify(site.toJSON().Parameters)).not.toMatch(/alb|vpcorigin/i)
  })

  it('keeps the ALB through the first deploy of a switch to Web Functions', () => {
    const first = variant({ sharedAlb: true })
    first.shared.resourceCountIs('AWS::ElasticLoadBalancingV2::LoadBalancer', 1)
    first.shared.resourceCountIs('AWS::EC2::VPCCidrBlock', 1)
    first.site.resourceCountIs('AWS::Lambda::WebFunction', 1)
  })

  it('keeps the Web Function network through the first deploy of a switch back', () => {
    const first = variant({ webCompute: 'fargate', webFunctionNetwork: true })
    first.shared.resourceCountIs('AWS::ElasticLoadBalancingV2::LoadBalancer', 1)
    first.shared.resourceCountIs('AWS::EC2::VPCCidrBlock', 1)
    first.shared.hasResourceProperties('AWS::SSM::Parameter', {
      Name: '/kukan/dev/shared/sg/web-connector',
    })
    first.site.resourceCountIs('AWS::Lambda::WebFunction', 0)
    first.site.resourceCountIs('AWS::ECS::Service', 2)
  })

  it('reminds that the first deploy of a switch kept the old shape', () => {
    const kept = (config: Partial<EnvironmentConfig>) =>
      validateSites({ ...WEB_FUNCTION, account: TEST_ACCOUNT, ...config })
        .filter((w) => w.key === 'kukan:web-compute-switch-kept')
        .map((w) => w.message)
    expect(kept({ sharedAlb: true })).toEqual([expect.stringMatching(/^sharedAlb: true/)])
    expect(kept({ webCompute: 'fargate', webFunctionNetwork: true })).toEqual([
      expect.stringMatching(/^webFunctionNetwork: true/),
    ])
    expect(kept({})).toEqual([])
  })

  it('refuses to drop what the sites of its webCompute need, or to set either single-site', () => {
    expect(() => variant({ webCompute: 'fargate', sharedAlb: false })).toThrow(
      /sharedAlb cannot be false/
    )
    expect(() => variant({ webFunctionNetwork: false })).toThrow(
      /webFunctionNetwork cannot be false/
    )
    expect(() => synthStage({ sharedAlb: true }, { 'aws:cdk:bundling-stacks': [] })).toThrow(
      /sharedAlb applies to the multi-site shape only/
    )
  })

  it('needs a domain of its own, which BETTER_AUTH_URL can name', () => {
    expect(() =>
      synthStage(
        { ...WEB_FUNCTION, sites: [{ name: 'citya', enableWaf: false }] },
        { 'aws:cdk:bundling-stacks': [] }
      )
    ).toThrow(/needs a domainName/)
  })

  it('needs the multi-site shape', () => {
    expect(() =>
      synthStage({ webCompute: 'web-function' }, { 'aws:cdk:bundling-stacks': [] })
    ).toThrow(/needs the multi-site shape/)
  })

  it('refuses a Bedrock region other than its own', () => {
    expect(() =>
      synthStage(
        { ...WEB_FUNCTION, bedrock: { region: 'us-east-1' } },
        { 'aws:cdk:bundling-stacks': [] }
      )
    ).toThrow(/reaches Bedrock only in its own region/)
  })

  it('warns of sizing that the chosen webCompute does not read', () => {
    const warnings = (config: Partial<EnvironmentConfig>) =>
      validateSites({ account: TEST_ACCOUNT, postgresVersion: '16', scale: 'medium', ...config })
        .filter((w) => w.key === 'kukan:web-compute-unused-overrides')
        .map((w) => w.message)
    expect(
      warnings({
        webCompute: 'web-function',
        sites: [{ name: 'citya', overrides: { web: { maxSize: 4 } } }],
      })
    ).toEqual([
      'webCompute "web-function" does not read sites[citya].overrides: web (it sizes the web by webFunction, ADR-068)',
    ])
    expect(
      warnings({
        webCompute: 'web-function',
        overrides: { dbPool: { webMax: 8, workerMax: 8 } },
        sites: [{ name: 'citya' }],
      })
    ).toEqual([
      'webCompute "web-function" does not read overrides: dbPool.webMax (it sizes the web by webFunction, ADR-068)',
    ])
    expect(
      warnings({
        overrides: { webFunction: { maxInstances: 4 } },
        sites: [{ name: 'citya' }],
      })
    ).toEqual([
      'webCompute "fargate" does not read overrides: webFunction (it sizes the web by web, dbPool.webMax, ADR-068)',
    ])
    expect(
      warnings({
        webCompute: 'web-function',
        sites: [{ name: 'citya', overrides: { webFunction: { maxInstances: 4 } } }],
      })
    ).toEqual([])
  })

  it('counts every instance and its own pool against the connection budget', () => {
    // small, four sites: per site 4 instances × 2 + the worker's 2 × 5 steady,
    // and 1 × 2 + 1 × 5 for each of the two sites a wave rolls
    const sites = Array.from({ length: 4 }, (_, i) => ({ name: `s${i + 1}`, albPriority: i + 1 }))
    const budget = (webCompute: EnvironmentConfig['webCompute']) =>
      validateSites({
        postgresVersion: '16',
        account: TEST_ACCOUNT,
        scale: 'small',
        webCompute,
        sites,
      })
        .filter((w) => w.key === 'kukan:site-connection-budget')
        .map((w) => w.message)
        .join('\n')
    expect(budget('web-function')).toMatch(/\(86 — steady 72 \+ 2 sites' rolling update 14\)/)
    expect(budget('fargate')).toMatch(/\(100 — steady 80 \+ 2 sites' rolling update 20\)/)
  })
})

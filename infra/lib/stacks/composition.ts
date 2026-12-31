/**
 * Stack composition functions (ADR-041).
 *
 * The all-in-one KukanStack and the multi-site Shared/Site stacks are built
 * from these two functions. They MUST stay plain functions taking the stack as
 * `scope` — wrapping them in a Construct would insert a node into the construct
 * tree, changing every logical ID and replacing all resources in deployed
 * single-site environments. The synth snapshot tests in `__tests__/` are the
 * guard: a diff there means an existing environment would see a CloudFormation
 * change.
 */

import { readFileSync } from 'node:fs'
import * as cdk from 'aws-cdk-lib'
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront'
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins'
import * as ec2 from 'aws-cdk-lib/aws-ec2'
import * as ecs from 'aws-cdk-lib/aws-ecs'
import type * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2'
import * as route53 from 'aws-cdk-lib/aws-route53'
import * as route53Targets from 'aws-cdk-lib/aws-route53-targets'
import * as s3 from 'aws-cdk-lib/aws-s3'
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager'
import * as servicediscovery from 'aws-cdk-lib/aws-servicediscovery'
import type { Construct } from 'constructs'
import {
  DEFAULT_AUDIT_LOG_RETENTION_DAYS,
  DEFAULT_CSP_MODE,
  DEFAULT_SIGN_IN_LOG_RETENTION_DAYS,
  DEFAULT_TRASH_RETENTION_DAYS,
} from '@kukan/shared/env'
import { ibisOfficeBootPolicy } from '@kukan/shared/ibis-office'
import { httpsOrigin, isInZone, siteDomainNames, type KukanConfig } from '../config.js'
import { athenaWorkGroupName, envPrefix } from '../naming.js'
import { NetworkConstruct } from '../constructs/network.js'
import { EcrAssetRetentionConstruct } from '../constructs/ecr-asset-retention.js'
import { DatabaseConstruct, type DbAccess } from '../constructs/database.js'
import { grantSendMail, MailDomainsConstruct, mailEnvironment } from '../constructs/mail.js'
import { grantAskForScan, MalwareScanConstruct } from '../constructs/malware-scan.js'
import { StorageConstruct } from '../constructs/storage.js'
import { SearchConstruct, type SearchDomainRef, type SearchTenant } from '../constructs/search.js'
import { BedrockProfilesConstruct } from '../constructs/ai.js'
import { WebServiceConstruct, type WebAppProps } from '../constructs/web-service.js'
import { WebFunctionConstruct } from '../constructs/web-function.js'
import { WorkerServiceConstruct } from '../constructs/worker-service.js'
import { CdnConstruct } from '../constructs/cdn.js'
import { createLogWorkGroup, supportsLegacyCdnLogging } from '../constructs/access-log.js'
import { SITE_ROUTING_HEADER } from '../constructs/shared-alb.js'

/** The hourly-billed "boxes" shared across sites (ADR-041). */
export interface SharedResources {
  network: NetworkConstruct
  database: DatabaseConstruct
  search?: SearchConstruct
  cluster: ecs.Cluster
  /** Where each site's worker is named, for the web to wake it (ADR-058 §3). */
  serviceNamespace: servicediscovery.IPrivateDnsNamespace
}

/** The shared ALB as imported by a SiteStack (ADR-049). */
export interface SharedAlbSurface {
  listener: elbv2.IApplicationListener
  dnsName: string
  vpcOrigin: cloudfront.IVpcOrigin
  /** This site's listener rule priority (config resolveAlbPriority). */
  priority: number
}

/**
 * What one site needs from the shared boxes. Single-site passes the constructs
 * directly; multi-site SiteStacks will pass SSM-imported handles (ADR-041).
 */
export interface SiteSurface {
  cluster: ecs.ICluster
  serviceNamespace: servicediscovery.IPrivateDnsNamespace
  /** SG for the site's own ALB — not needed on the shared ALB. */
  albSecurityGroup?: ec2.ISecurityGroup
  webSecurityGroup: ec2.ISecurityGroup
  /** SG for the site's Web Function connector; set where `webCompute` is web-function. */
  webConnectorSecurityGroup?: ec2.ISecurityGroup
  workerSecurityGroup: ec2.ISecurityGroup
  db: DbAccess
  searchDomain?: SearchDomainRef
  /** Per-site OPENSEARCH_INDEX_PREFIX (ADR-041). Unset → containers use the app default. */
  searchIndexPrefix?: string
  /** Per-site web image build args (KUKAN_BRAND, ADR-042). */
  webImageBuildArgs?: Record<string, string>
  /** Shared ALB to attach to; unset → the site gets its own ALB (ADR-049). */
  sharedAlb?: SharedAlbSurface
}

/** Handles the composing stack needs after composition (ordering, backup). */
export interface SiteResources {
  /** The web, on Fargate or on a Web Function (ADR-068). */
  web: WebServiceConstruct | WebFunctionConstruct
  workerService: WorkerServiceConstruct
  bucket: s3.IBucket
}

/** Edge resources created in us-east-1 (KukanGlobalStack) or supplied as ARNs. */
export interface EdgeArns {
  certificateArn?: string
  webAclArn?: string
}

/**
 * Create the shared resources on `scope` (ids unchanged from the pre-split
 * stack). `searchTenants` are the sites that get a role on the search domain.
 */
export function composeShared(
  scope: Construct,
  config: KukanConfig,
  searchTenants: SearchTenant[]
): SharedResources {
  const network = new NetworkConstruct(scope, 'Network', { config })

  const database = new DatabaseConstruct(scope, 'Database', {
    config,
    vpc: network.vpc,
    dbSecurityGroup: network.dbSecurityGroup,
  })

  let search: SearchConstruct | undefined
  if (config.enableOpenSearch) {
    search = new SearchConstruct(scope, 'Search', {
      config,
      vpc: network.vpc,
      searchSecurityGroup: network.searchSecurityGroup,
      tenants: searchTenants,
    })
  }

  // Env-prefixed name for readability + multi-environment uniqueness (ADR-031).
  const cluster = new ecs.Cluster(scope, 'Cluster', {
    vpc: network.vpc,
    clusterName: envPrefix(scope),
    // Left unset, ECS Exec logs sessions through the containers' awslogs
    // driver: what a shell prints would land beside the application logs
    executeCommandConfiguration: { logging: ecs.ExecuteCommandLogging.NONE },
  })

  // Not a box: an account/region-wide side effect (lifecycle policy on the
  // bootstrap container-assets repository), applied once per environment.
  new EcrAssetRetentionConstruct(scope, 'EcrAssetRetention', { keep: config.ecrImageRetention })

  new MailDomainsConstruct(scope, 'MailDomains', config.mailDomains)

  // Where the sites' access log tables are queried from (CdnConstruct makes the
  // tables under the same region condition)
  if (supportsLegacyCdnLogging(cdk.Stack.of(scope).region)) {
    createLogWorkGroup(scope)
  }

  // One private DNS namespace for the environment; each site's worker takes
  // a name of its own in it (ADR-058 §3). DNS rather than Service Connect: the
  // web resolves the name through the VPC resolver, with no proxy beside it.
  const serviceNamespace = new servicediscovery.PrivateDnsNamespace(scope, 'ServiceNamespace', {
    name: `${envPrefix(scope)}.internal`,
    vpc: network.vpc,
  })

  return { network, database, search, cluster, serviceNamespace }
}

/** Create one site's resources on `scope` (ids unchanged from the pre-split stack). */
export function composeSite(
  scope: Construct,
  config: KukanConfig,
  surface: SiteSurface,
  edge: EdgeArns = {}
): SiteResources {
  // --- Auth Secret ---
  const authSecret = new secretsmanager.Secret(scope, 'AuthSecret', {
    generateSecretString: { excludePunctuation: true, passwordLength: 64 },
  })

  // --- Storage (S3) ---
  const storage = new StorageConstruct(scope, 'Storage', { config })

  // --- GA4 Analytics (optional) ---
  // After deploy, find the secret ARNs in the stack outputs or Secrets Manager console,
  // then set the values via:
  //   aws secretsmanager put-secret-value --secret-id <Ga4PropertyIdSecret ARN> --secret-string "123456789"
  //   aws secretsmanager put-secret-value --secret-id <Ga4ClientEmailSecret ARN> --secret-string "sa@project.iam.gserviceaccount.com"
  //   aws secretsmanager put-secret-value --secret-id <Ga4PrivateKeySecret ARN> --secret-string "$(cat key.pem)"
  let ga4PropertyIdSecret: secretsmanager.ISecret | undefined
  let ga4ClientEmailSecret: secretsmanager.ISecret | undefined
  let ga4PrivateKeySecret: secretsmanager.ISecret | undefined
  if (config.enableGa4DataApi) {
    ga4PropertyIdSecret = new secretsmanager.Secret(scope, 'Ga4PropertyIdSecret', {
      description: 'GA4 property ID (numeric)',
    })
    ga4ClientEmailSecret = new secretsmanager.Secret(scope, 'Ga4ClientEmailSecret', {
      description: 'GA4 service account email',
    })
    ga4PrivateKeySecret = new secretsmanager.Secret(scope, 'Ga4PrivateKeySecret', {
      description: 'GA4 service account private key',
    })
  }

  // --- Web Service (ECS Fargate + internal ALB) ---
  // CloudFront connects to ALB via VPC origin — no public IPs on ALB.
  // On the shared ALB (ADR-049) the site is routed by the X-Kukan-Site header:
  // the listener rule below matches the value the CloudFront origin sends —
  // both sides of that contract are wired here.
  const siteKey = envPrefix(scope)
  const { sharedAlb } = surface
  const bedrockProfiles = new BedrockProfilesConstruct(scope, 'BedrockProfiles', config).arns
  const webApp: WebAppProps = {
    config,
    database: surface.db,
    authSecret,
    bucket: storage.bucket,
    searchDomain: surface.searchDomain,
    searchIndexPrefix: surface.searchIndexPrefix,
    bedrockProfiles,
    imageBuildArgs: surface.webImageBuildArgs,
    ga4PropertyIdSecret,
    ga4ClientEmailSecret,
    ga4PrivateKeySecret,
  }
  // The web and CloudFront's way to it, decided together.
  // Web Function: its endpoint over HTTPS, signed by OAC. Signed always: with a
  // viewer's own Authorization (Basic auth) CloudFront would otherwise send the
  // request unsigned, and the endpoint refuses it.
  // Own ALB: the VpcOrigin resource is created at bind time under the
  // distribution, so building the origin here keeps the single-site logical ids.
  // Shared ALB: the imported VPC origin carries no domain name — pass the ALB's.
  let web: WebServiceConstruct | WebFunctionConstruct
  let origin: cloudfront.IOrigin
  let webFunction: WebFunctionConstruct | undefined
  let loadBalancer: elbv2.IApplicationLoadBalancer | undefined
  if (config.webCompute === 'web-function') {
    if (!surface.webConnectorSecurityGroup) {
      throw new Error('A Web Function site needs the shared connector security group (ADR-068)')
    }
    // Without one, BETTER_AUTH_URL would be the distribution's domain, and the
    // distribution's origin is this function's endpoint: a cycle
    if (!config.domainName) {
      throw new Error(
        'A Web Function site needs a domainName: the CloudFront domain cannot be its ' +
          'BETTER_AUTH_URL, since CloudFront itself points at the function (ADR-068)'
      )
    }
    web = webFunction = new WebFunctionConstruct(scope, 'WebFunction', {
      ...webApp,
      vpc: surface.cluster.vpc,
      connectorSecurityGroup: surface.webConnectorSecurityGroup,
    })
    const oac = new cloudfront.FunctionUrlOriginAccessControl(scope, 'WebFunctionOac', {
      signing: cloudfront.Signing.SIGV4_ALWAYS_AMZ_AUTH,
    })
    origin = new origins.HttpOrigin(webFunction.domainName, {
      protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY,
      originAccessControlId: oac.originAccessControlId,
    })
  } else {
    const service = new WebServiceConstruct(scope, 'WebService', {
      ...webApp,
      cluster: surface.cluster,
      albSecurityGroup: surface.albSecurityGroup,
      webSecurityGroup: surface.webSecurityGroup,
      sharedListener: sharedAlb && {
        listener: sharedAlb.listener,
        priority: sharedAlb.priority,
        siteKey,
      },
    })
    web = service
    loadBalancer = service.loadBalancer
    origin = sharedAlb
      ? origins.VpcOrigin.withVpcOrigin(sharedAlb.vpcOrigin, {
          domainName: sharedAlb.dnsName,
          customHeaders: { [SITE_ROUTING_HEADER]: siteKey },
        })
      : origins.VpcOrigin.withApplicationLoadBalancer(service.loadBalancer!, {
          protocolPolicy: cloudfront.OriginProtocolPolicy.HTTP_ONLY,
          httpPort: 80,
        })
  }

  // --- Worker Service (ECS Fargate) ---
  const workerService = new WorkerServiceConstruct(scope, 'WorkerService', {
    config,
    cluster: surface.cluster,
    workerSecurityGroup: surface.workerSecurityGroup,
    database: surface.db,
    authSecret,
    bucket: storage.bucket,
    serviceNamespace: surface.serviceNamespace,
    searchDomain: surface.searchDomain,
    searchIndexPrefix: surface.searchIndexPrefix,
    bedrockProfiles,
  })
  web.addEnvironment('WORKER_WAKE_URL', workerService.wakeUrl)

  // --- CDN (CloudFront) ---
  const cdn = new CdnConstruct(scope, 'CDN', {
    config,
    origin,
    certificateArn: edge.certificateArn,
    webAclArn: edge.webAclArn,
    staticFiles: webFunction && {
      origin: origins.S3BucketOrigin.withOriginAccessControl(webFunction.staticBucket),
      // The origins the web's proxy reads from BETTER_AUTH_URL and
      // TRUSTED_ORIGINS, which a Web Function site always has a domain for
      ibisOfficePolicy: ibisOfficeBootPolicy(
        siteDomainNames(config).map(httpsOrigin),
        ibisOfficeDir()
      ),
    },
  })

  webFunction?.allowDistribution(cdn.distribution)

  // Set BETTER_AUTH_URL to CloudFront domain when no custom domain
  if (!config.domainName) {
    web.addEnvironment('BETTER_AUTH_URL', `https://${cdn.distributionDomainName}`)
  }

  // Set only to turn it off, so a site left on keeps the task definition it had
  if (!config.generatorMeta) web.addEnvironment('GENERATOR_META_ENABLED', 'false')
  // Likewise set only away from the default
  if (config.officePreviewViewer !== 'ibis-office') {
    web.addEnvironment('OFFICE_PREVIEW_VIEWER', config.officePreviewViewer)
  }
  if (config.cspMode !== DEFAULT_CSP_MODE) web.addEnvironment('CSP_MODE', config.cspMode)
  if (config.malwareScan) {
    new MalwareScanConstruct(scope, 'MalwareScan', storage.bucket)
    grantAskForScan(workerService.service.taskDefinition.taskRole)
    // The web holds an upload back, the worker reads the result
    for (const service of [web, workerService]) {
      service.addEnvironment('MALWARE_SCAN', 'true')
      service.addEnvironment('MALWARE_SCANNER', 'guardduty')
    }
  }
  if (config.trashRetentionDays !== DEFAULT_TRASH_RETENTION_DAYS) {
    // The worker purges, the web says when
    for (const service of [web, workerService]) {
      service.addEnvironment('TRASH_RETENTION_DAYS', String(config.trashRetentionDays))
    }
  }
  if (config.signInLogRetentionDays !== DEFAULT_SIGN_IN_LOG_RETENTION_DAYS) {
    workerService.addEnvironment(
      'SIGN_IN_LOG_RETENTION_DAYS',
      String(config.signInLogRetentionDays)
    )
  }
  if (config.auditLogRetentionDays !== DEFAULT_AUDIT_LOG_RETENTION_DAYS) {
    workerService.addEnvironment('AUDIT_LOG_RETENTION_DAYS', String(config.auditLogRetentionDays))
  }

  if (config.mail) {
    // The web has to know that mail is on; only the worker sends it (ADR-083)
    const environment = mailEnvironment(config.mail, cdk.Stack.of(scope).region)
    for (const [key, value] of Object.entries(environment)) {
      web.addEnvironment(key, value)
      workerService.addEnvironment(key, value)
    }
    grantSendMail(workerService.service.taskDefinition.taskRole, config.mail.address)
  }

  if (config.nameSiteInUserAgent) {
    workerService.addEnvironment(
      'USER_AGENT_URL',
      `https://${config.domainName ?? cdn.distributionDomainName}`
    )
  }

  // --- DNS Records (A and AAAA Alias → CloudFront) ---
  if (config.domainName && config.hostedZoneId && config.hostedZoneName) {
    const hostedZone = route53.HostedZone.fromHostedZoneAttributes(scope, 'Zone', {
      hostedZoneId: config.hostedZoneId,
      zoneName: config.hostedZoneName,
    })
    const target = route53.RecordTarget.fromAlias(
      new route53Targets.CloudFrontTarget(cdn.distribution)
    )
    // Records for the names under the zone alone; the owner of any other points
    // it from their own DNS. The first such name keeps the records' original
    // IDs, so swapping domainName with a name outside the zone keeps them
    const names = siteDomainNames(config).filter((name) => isInZone(name, config.hostedZoneName!))
    names.forEach((recordName, i) => {
      const suffix = i === 0 ? '' : ` ${recordName}`
      const record = { zone: hostedZone, recordName, target }
      new route53.ARecord(scope, `DnsRecord${suffix}`, record)
      // An alias answers for its own type only: IPv6 viewers need the AAAA beside the A
      if (config.enableIpv6Dns) new route53.AaaaRecord(scope, `DnsRecordV6${suffix}`, record)
    })
  }

  // --- Outputs ---
  new cdk.CfnOutput(scope, 'CloudFrontDomainName', {
    value: cdn.distributionDomainName,
    description: 'CloudFront Distribution Domain Name',
  })
  // The shared ALB's name is published once, as the SharedStack's SSM parameter
  if (loadBalancer) {
    new cdk.CfnOutput(scope, 'AlbDnsName', {
      value: loadBalancer.loadBalancerDnsName,
      description: 'ALB DNS Name (internal, behind CloudFront)',
    })
  }
  new cdk.CfnOutput(scope, 'BucketName', {
    value: storage.bucket.bucketName,
    description: 'S3 Bucket Name',
  })
  if (cdn.accessLog) {
    new cdk.CfnOutput(scope, 'CdnLogBucketName', {
      value: cdn.accessLog.bucket.bucketName,
      description: 'CloudFront access log bucket',
    })
    new cdk.CfnOutput(scope, 'CdnLogTable', {
      value: cdn.accessLog.tableRef,
      description: 'CloudFront access log table (Athena)',
    })
    new cdk.CfnOutput(scope, 'CdnLogWorkGroup', {
      value: athenaWorkGroupName(scope),
      description: 'Athena workgroup for the access log table',
    })
  }

  return { web, workerService, bucket: storage.bucket }
}

/**
 * The ibisOffice app's directory, as the web names it (apps/web/src/lib/ibis-office.ts):
 * by the version the committed archive's manifest gives.
 */
function ibisOfficeDir(): string {
  const manifest = JSON.parse(
    readFileSync(
      new URL('../../../apps/web/vendor/ibis-office/manifest.json', import.meta.url),
      'utf8'
    )
  ) as { version: string }
  return `/vendor/ibis-office/${manifest.version}/`
}

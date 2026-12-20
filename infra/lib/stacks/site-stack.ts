/**
 * KUKAN Site Stack (ADR-041)
 * One site's resources on the shared boxes: site database + role, S3 bucket,
 * ECS web/worker services (worker in the shared namespace), target group +
 * listener rule on the shared ALB (ADR-049), CloudFront (+ domain), secrets,
 * logs.
 * Reads the shared surface from SSM parameters written by KukanSharedStack —
 * never CloudFormation exports.
 */

import * as cdk from 'aws-cdk-lib'
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront'
import * as ec2 from 'aws-cdk-lib/aws-ec2'
import * as ecs from 'aws-cdk-lib/aws-ecs'
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2'
import * as servicediscovery from 'aws-cdk-lib/aws-servicediscovery'
import * as ssm from 'aws-cdk-lib/aws-ssm'
import type { Construct } from 'constructs'
import {
  resolveAlbPriority,
  resolveSiteConfig,
  type EnvironmentConfig,
  type SiteConfig,
} from '../config.js'
import { composeSite } from './composition.js'
import { envPrefix, sharedParamName, type SharedParam, type SiteScopedStack } from '../naming.js'
import { BackupConstruct } from '../constructs/backup.js'
import { SiteDatabaseConstruct } from '../constructs/site-database.js'

/** The site's build args of the web: its brand (ADR-042). */
export function webImageBuildArgs(site: SiteConfig): Record<string, string> | undefined {
  // 'default' == unset: no build arg → resolved via the @/brand tsconfig path
  return site.brand && site.brand !== 'default' ? { KUKAN_BRAND: site.brand } : undefined
}

export interface KukanSiteStackProps extends cdk.StackProps {
  envConfig: EnvironmentConfig
  site: SiteConfig
  /** Site's viewer certificate ARN (pasted, or created in KukanGlobalStack). */
  globalCertificateArn?: string
  /** Site's WAF WebACL ARN (pasted, or the shared one from KukanGlobalStack). */
  globalWebAclArn?: string
}

export class KukanSiteStack extends cdk.Stack implements SiteScopedStack {
  /** Extends every resourceName()/envPrefix() result to kukan-<env>-<site>-*. */
  readonly kukanSiteName: string

  constructor(scope: Construct, id: string, props: KukanSiteStackProps) {
    super(scope, id, props)
    this.kukanSiteName = props.site.name
    // Over the stage's `_shared` (the tag nearer the resource wins)
    cdk.Tags.of(this).add('kukan:site', props.site.name)

    const config = resolveSiteConfig(this, props.envConfig, props.site)

    // Deploy-time SSM resolution (CFN parameter type AWS::SSM::Parameter::Value).
    // Not valueFromLookup — its synth-time context cache would go stale when the
    // shared boxes change (ADR-041).
    const read = (suffix: SharedParam) =>
      ssm.StringParameter.valueForStringParameter(this, sharedParamName(this, suffix))

    // NetworkConstruct pins maxAzs: 2, so every list has exactly 2 entries —
    // the assumed length Fn.split needs to work with deploy-time tokens.
    const splitPair = (value: string) => cdk.Fn.split(',', value, 2)
    const vpc = ec2.Vpc.fromVpcAttributes(this, 'SharedVpc', {
      vpcId: read('vpc/id'),
      availabilityZones: splitPair(read('vpc/azs')),
      publicSubnetIds: splitPair(read('vpc/public-subnet-ids')),
      isolatedSubnetIds: splitPair(read('vpc/isolated-subnet-ids')),
    })
    // Imported for its subnet IDs alone
    cdk.Validations.of(vpc).acknowledge({
      id: 'Construct-Annotations::@aws-cdk/aws-ec2:noSubnetRouteTableId',
      reason: 'no route table of the shared VPC is read',
    })
    // A template-wide rule, so it cannot be scoped to the VPC
    cdk.Validations.of(this).acknowledge({
      id: 'CloudFormation-Validate::W2001',
      reason: 'the vpc/azs parameter only fills a field fromVpcAttributes requires',
    })
    const cluster = ecs.Cluster.fromClusterAttributes(this, 'SharedCluster', {
      clusterName: read('ecs/cluster-name'),
      vpc,
    })
    const importNamespace = () => {
      const namespaceId = read('cloudmap/namespace-id')
      return servicediscovery.PrivateDnsNamespace.fromPrivateDnsNamespaceAttributes(
        this,
        'SharedServiceNamespace',
        {
          namespaceId,
          namespaceName: read('cloudmap/namespace-name'),
          namespaceArn: this.formatArn({
            service: 'servicediscovery',
            resource: 'namespace',
            resourceName: namespaceId,
          }),
        }
      )
    }
    const importSg = (importId: string, suffix: SharedParam) =>
      ec2.SecurityGroup.fromSecurityGroupId(this, importId, read(suffix), { mutable: false })

    const siteDatabase = new SiteDatabaseConstruct(this, 'SiteDatabase', {
      siteName: props.site.name,
      dbHost: read('db/endpoint'),
      dbPort: read('db/port'),
      masterSecretArn: read('db/master-secret-arn'),
      vpc,
      dbAccessSecurityGroup: importSg('DbAccessSg', 'sg/db-access'),
    })

    // Only the shape in use reads the ALB or the connector SG, so that the
    // second deploy of a switch can drop the other from the shared stack
    // (config sharedAlb / webFunctionNetwork)
    const onWebFunction = config.webCompute === 'web-function'
    const site = composeSite(
      this,
      config,
      {
        cluster,
        serviceNamespace: importNamespace(),
        sharedAlb: onWebFunction
          ? undefined
          : {
              listener: elbv2.ApplicationListener.fromApplicationListenerAttributes(
                this,
                'SharedAlbListener',
                {
                  listenerArn: read('alb/listener-arn'),
                  securityGroup: importSg('AlbSg', 'sg/alb'),
                }
              ),
              dnsName: read('alb/dns-name'),
              vpcOrigin: cloudfront.VpcOrigin.fromVpcOriginId(
                this,
                'SharedVpcOrigin',
                read('cloudfront/vpc-origin-id')
              ),
              priority: resolveAlbPriority(props.site),
            },
        webSecurityGroup: importSg('WebSg', 'sg/web'),
        webConnectorSecurityGroup: onWebFunction
          ? importSg('WebConnectorSg', 'sg/web-connector')
          : undefined,
        workerSecurityGroup: importSg('WorkerSg', 'sg/worker'),
        db: siteDatabase,
        searchDomain: config.enableOpenSearch
          ? { endpoint: read('search/endpoint'), arn: read('search/arn') }
          : undefined,
        // kukan-<env>-<site> → index kukan-<env>-<site>-search on the shared domain
        searchIndexPrefix: envPrefix(this),
        webImageBuildArgs: webImageBuildArgs(props.site),
      },
      {
        certificateArn: props.globalCertificateArn,
        webAclArn: props.globalWebAclArn,
      }
    )

    // Tasks run drizzle migrations at startup — the database must exist first
    site.web.node.addDependency(siteDatabase.customResource)
    site.workerService.node.addDependency(siteDatabase.customResource)

    // Bucket half of AWS Backup (ADR-037) — own vault kukan-<env>-<site>-backup;
    // the shared DB plan lives in KukanSharedStack
    if (config.backup.awsBackup) {
      new BackupConstruct(this, 'Backup', { config, bucket: site.bucket })
    }
  }
}

/**
 * KUKAN Database Construct
 * RDS PostgreSQL (small) or Aurora Serverless v2 (medium/large).
 * Credentials stored in Secrets Manager.
 */

import * as cdk from 'aws-cdk-lib'
import * as ec2 from 'aws-cdk-lib/aws-ec2'
import * as ecs from 'aws-cdk-lib/aws-ecs'
import * as rds from 'aws-cdk-lib/aws-rds'
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager'
import { Construct } from 'constructs'
import { rdsInstanceClass, type KukanConfig, type PostgresVersion } from '../config.js'
import { POSTGRES_VERSIONS } from '../config/types.js'
import { envPrefix } from '../naming.js'

/**
 * How the web and worker connect: verifying the server against the RDS CA
 * bundle, which the Dockerfile's `base` stage puts at this path.
 */
export const POSTGRES_TLS_ENVIRONMENT = {
  POSTGRES_SSLMODE: 'verify-full',
  POSTGRES_SSLROOTCERT: '/etc/ssl/rds-ca.crt',
} as const

/**
 * What every version's parameter group sets. Logical replication lets the
 * database be the blue side of a blue/green deployment, which copies it to the
 * new major; only on request, since it keeps an Aurora writer from pausing at
 * 0 ACUs. Static: a change takes effect at the next reboot.
 */
function parametersOf(config: KukanConfig): Record<string, string> {
  return config.postgresLogicalReplication ? { 'rds.logical_replication': '1' } : {}
}

/** The majors alone, as for Aurora below */
const RDS_ENGINE_VERSIONS: Record<PostgresVersion, rds.PostgresEngineVersion> = {
  '16': rds.PostgresEngineVersion.VER_16,
  '18': rds.PostgresEngineVersion.VER_18,
}

export interface DatabaseProps {
  config: KukanConfig
  vpc: ec2.IVpc
  dbSecurityGroup: ec2.ISecurityGroup
}

/**
 * Postgres connection surface consumed by the web/worker services. Satisfied by
 * DatabaseConstruct (single-site) and, under ADR-041, by a per-site credentials
 * wrapper — the services stay ignorant of which one they got.
 */
export interface DbAccess {
  /** Non-secret POSTGRES_* environment variables for ECS containers */
  buildPostgresEnvironment(): Record<string, string>
  /** POSTGRES_USER/PASSWORD as ECS secrets (injected at runtime via Secrets Manager) */
  buildPostgresSecrets(): Record<string, ecs.Secret>
}

export class DatabaseConstruct extends Construct {
  readonly secret: secretsmanager.ISecret
  readonly endpoint: string
  readonly port: number
  /** Cluster/instance ARN — AWS Backup selection target (ADR-037). */
  readonly dbArn: string

  constructor(scope: Construct, id: string, props: DatabaseProps) {
    super(scope, id)

    const { config, vpc, dbSecurityGroup } = props
    const caCertificate = rds.CaCertificate.of(config.rdsCaCertificate)

    const version = config.postgresVersion
    const latest = POSTGRES_VERSIONS[POSTGRES_VERSIONS.length - 1]
    if (version !== latest) {
      cdk.Annotations.of(this).addWarningV2(
        'kukan:postgres-version-behind',
        `The database runs PostgreSQL ${version}; ${latest} is recommended. Set postgresVersion: '${latest}' ` +
          'to upgrade in place (with downtime), or upgrade by blue/green first ' +
          '(docs/specs/en/phase4-deploy.md)'
      )
    }

    if (config.db.engine === 'aurora') {
      // The major alone: Aurora creates a cluster on its current default minor,
      // and a minor pinned here fails to create once AWS stops offering it. The
      // template's value changes only with `postgresVersion`, so a deployment
      // never moves the minor; the automatic minor upgrade does.
      // `postgresMinorVersion` names a full version on the cluster alone, for an
      // existing environment to match a database on a newer minor than the
      // default; a new environment leaves it out
      const engineOf = (v: PostgresVersion, full: string = v) =>
        rds.DatabaseClusterEngine.auroraPostgres({
          version: rds.AuroraPostgresEngineVersion.of(full, v),
        })
      // A group for every version offered, not only the one in use: a
      // blue/green deployment names the newer one for green, and the older one
      // stays in use by the old database after the switchover
      const parameterGroups = new Map(
        POSTGRES_VERSIONS.map((v) => {
          const group = new rds.ParameterGroup(this, `ClusterParameters${v}`, {
            engine: engineOf(v),
            name: `${envPrefix(this)}-aurora-postgresql${v}`,
            description: `KUKAN Aurora PostgreSQL ${v}`,
            parameters: parametersOf(config),
          })
          // A group no cluster uses is synthesized only once bound
          group.bindToCluster({})
          return [v, group]
        })
      )
      const cluster = new rds.DatabaseCluster(this, 'AuroraCluster', {
        clusterIdentifier: envPrefix(this),
        engine: engineOf(version, config.postgresMinorVersion),
        parameterGroup: parameterGroups.get(version),
        serverlessV2MinCapacity: config.db.minAcu ?? 0,
        serverlessV2MaxCapacity: config.db.maxAcu ?? 2,
        // The CA is an instance's setting in Aurora, not the cluster's
        writer: rds.ClusterInstance.serverlessV2('Writer', { caCertificate }),
        ...(config.db.multiAz
          ? { readers: [rds.ClusterInstance.serverlessV2('Reader', { caCertificate })] }
          : {}),
        vpc,
        vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
        securityGroups: [dbSecurityGroup],
        defaultDatabaseName: 'kukan',
        backup: { retention: cdk.Duration.days(config.backup.dbBackupRetentionDays) },
        removalPolicy: cdk.RemovalPolicy.SNAPSHOT,
        deletionProtection: config.db.deletionProtection,
        storageEncrypted: true,
      })
      this.secret = cluster.secret!
      this.endpoint = cluster.clusterEndpoint.hostname
      this.port = cluster.clusterEndpoint.port
      this.dbArn = cluster.clusterArn
    } else {
      // The group's family comes from the major; the instance may name a full
      // version (`postgresMinorVersion`, as for Aurora above)
      const engineOf = (v: PostgresVersion, full?: string) =>
        rds.DatabaseInstanceEngine.postgres({
          version: full ? rds.PostgresEngineVersion.of(full, v) : RDS_ENGINE_VERSIONS[v],
        })
      // One per version offered, as for Aurora above
      const parameterGroups = new Map(
        POSTGRES_VERSIONS.map((v) => {
          const group = new rds.ParameterGroup(this, `Parameters${v}`, {
            engine: engineOf(v),
            name: `${envPrefix(this)}-postgres${v}`,
            description: `KUKAN PostgreSQL ${v}`,
            parameters: parametersOf(config),
          })
          group.bindToInstance({})
          return [v, group]
        })
      )
      const instance = new rds.DatabaseInstance(this, 'RdsInstance', {
        instanceIdentifier: envPrefix(this),
        engine: engineOf(version, config.postgresMinorVersion),
        parameterGroup: parameterGroups.get(version),
        // Lets raising `postgresVersion` upgrade in place; the version moves
        // only when the template's does
        allowMajorVersionUpgrade: true,
        // config validates the `db.<family>.<size>` shape; CDK re-adds the `db.` prefix
        instanceType: new ec2.InstanceType(rdsInstanceClass(config.db).replace(/^db\./, '')),
        vpc,
        vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
        securityGroups: [dbSecurityGroup],
        databaseName: 'kukan',
        multiAz: config.db.multiAz,
        allocatedStorage: 20,
        maxAllocatedStorage: 100,
        backupRetention: cdk.Duration.days(config.backup.dbBackupRetentionDays),
        storageEncrypted: true,
        removalPolicy: cdk.RemovalPolicy.SNAPSHOT,
        deletionProtection: config.db.deletionProtection,
        caCertificate,
      })
      this.secret = instance.secret!
      this.endpoint = instance.instanceEndpoint.hostname
      this.port = instance.instanceEndpoint.port
      this.dbArn = instance.instanceArn
    }

    cdk.Tags.of(this).add('kukan:component', 'database')
  }

  /** Non-secret POSTGRES_* environment variables for ECS containers */
  buildPostgresEnvironment(): Record<string, string> {
    return {
      POSTGRES_HOST: this.endpoint,
      POSTGRES_PORT: String(this.port),
      POSTGRES_DB: 'kukan',
      ...POSTGRES_TLS_ENVIRONMENT,
    }
  }

  /** POSTGRES_USER/PASSWORD as ECS secrets (injected at runtime via Secrets Manager) */
  buildPostgresSecrets(): Record<string, ecs.Secret> {
    return {
      POSTGRES_USER: ecs.Secret.fromSecretsManager(this.secret, 'username'),
      POSTGRES_PASSWORD: ecs.Secret.fromSecretsManager(this.secret, 'password'),
    }
  }
}

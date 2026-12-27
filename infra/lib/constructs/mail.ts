/**
 * Mail through Amazon SES (ADR-083): the domains it is sent from, which the
 * environment holds, and what lets one site send as its own address.
 */

import * as cdk from 'aws-cdk-lib'
import * as iam from 'aws-cdk-lib/aws-iam'
import * as route53 from 'aws-cdk-lib/aws-route53'
import * as ses from 'aws-cdk-lib/aws-ses'
import { Construct } from 'constructs'
import type { KukanConfig, MailDomain } from '../config.js'

/** An SES identity with Easy DKIM for each domain that does not exist yet. */
export class MailDomainsConstruct extends Construct {
  constructor(scope: Construct, id: string, domains: MailDomain[]) {
    super(scope, id)
    for (const { name, hostedZoneId, existing } of domains) {
      if (existing) continue
      const { dkimRecords } = new ses.EmailIdentity(this, name, {
        identity: ses.Identity.domain(name),
      })
      dkimRecords.forEach((record, i) => {
        if (hostedZoneId) {
          // The L1: the L2 would append the zone's name to what is still a token
          new route53.CfnRecordSet(this, `${name} Dkim${i + 1}`, {
            hostedZoneId,
            name: record.name,
            type: 'CNAME',
            ttl: '1800',
            resourceRecords: [record.value],
          })
        } else {
          new cdk.CfnOutput(this, `${name} Dkim${i + 1}`, {
            value: `${record.name} CNAME ${record.value}`,
            description: `DNS record that verifies ${name} for sending mail`,
          })
        }
      })
    }
  }
}

/** What the containers read to send the site's mail through SES. */
export function mailEnvironment(
  { from, replyTo }: NonNullable<KukanConfig['mail']>,
  region: string
): Record<string, string> {
  return {
    MAIL_TRANSPORT: 'ses',
    MAIL_FROM: from,
    ...(replyTo && { MAIL_REPLY_TO: replyTo }),
    SES_REGION: region,
  }
}

/**
 * Let a task send as the site's address and no other. The condition is what
 * holds it: SES may also ask for the recipient's identity where the account has
 * verified that address, and for the configuration set that a domain made
 * elsewhere has as its default, so the resource is any of either.
 */
export function grantSendMail(role: iam.IRole, address: string): void {
  role.addToPrincipalPolicy(
    new iam.PolicyStatement({
      actions: ['ses:SendEmail', 'ses:SendRawEmail'],
      resources: ['identity', 'configuration-set'].map(
        (type) => `arn:${cdk.Aws.PARTITION}:ses:${cdk.Aws.REGION}:${cdk.Aws.ACCOUNT_ID}:${type}/*`
      ),
      conditions: { StringEquals: { 'ses:FromAddress': address } },
    })
  )
}

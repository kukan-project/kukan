/** Synth tests for mail through SES (ADR-083). */

import { describe, expect, it } from 'vitest'
import * as cdk from 'aws-cdk-lib'
import { Match, type Template } from 'aws-cdk-lib/assertions'
import { resolveSiteConfig, type EnvironmentConfig, type SiteConfig } from '../config.js'
import {
  containerEnvs,
  stackTemplate,
  synthStage,
  TEST_ACCOUNT,
  TEST_REGION,
} from './helpers/synth.js'

/** The statements that let a role of the template send mail, by the policy's ID */
const sendGrants = (template: Template) =>
  Object.entries(template.findResources('AWS::IAM::Policy')).flatMap(([id, { Properties }]) =>
    (Properties.PolicyDocument.Statement as { Action: unknown; Resource: unknown }[])
      .filter(({ Action }) => JSON.stringify(Action).includes('ses:'))
      .map((statement) => ({ id, statement }))
  )

describe('multi-site mail', () => {
  const stage = synthStage({
    scale: 'small',
    mailDomains: [
      { name: 'Example.jp', hostedZoneId: 'Z0000000000000000000' },
      { name: 'byhand.example' },
      { name: 'elsewhere.example', existing: true },
    ],
    sites: [
      {
        name: 'citya',
        enableWaf: false,
        mail: { from: 'City A <a@example.jp>', replyTo: 'help@city-a.example' },
      },
      { name: 'cityb', enableWaf: false, mail: { from: 'b@example.jp' } },
      { name: 'cityc', enableWaf: false },
    ],
  })
  const shared = stackTemplate(stage, 'KukanSharedStack')
  const siteA = stackTemplate(stage, 'KukanSiteStackCitya')
  const siteB = stackTemplate(stage, 'KukanSiteStackCityb')
  const siteC = stackTemplate(stage, 'KukanSiteStackCityc')

  it('makes each domain once, on the shared stack, and leaves the existing one alone', () => {
    const made = Object.values(shared.findResources('AWS::SES::EmailIdentity')).map(
      ({ Properties }) => Properties.EmailIdentity
    )
    expect(made.sort()).toEqual(['byhand.example', 'example.jp'])
    for (const site of [siteA, siteB, siteC]) site.resourceCountIs('AWS::SES::EmailIdentity', 0)
  })

  it('puts the DKIM records in the zone, or in the outputs where there is none', () => {
    shared.resourceCountIs('AWS::Route53::RecordSet', 3)
    for (const i of [1, 2, 3]) {
      shared.hasResourceProperties('AWS::Route53::RecordSet', {
        Type: 'CNAME',
        HostedZoneId: 'Z0000000000000000000',
        Name: { 'Fn::GetAtt': [Match.stringLikeRegexp('examplejp'), `DkimDNSTokenName${i}`] },
        ResourceRecords: [{ 'Fn::GetAtt': [Match.anyValue(), `DkimDNSTokenValue${i}`] }],
      })
    }
    const outputs = Object.values(shared.findOutputs('*')).filter(({ Description }) =>
      String(Description).includes('byhand.example')
    )
    expect(outputs).toHaveLength(3)
    outputs.forEach(({ Value }, i) => {
      expect(JSON.stringify(Value)).toMatch(
        new RegExp(`DkimDNSTokenName${i + 1}".* CNAME .*DkimDNSTokenValue${i + 1}"`)
      )
    })
  })

  it('tells the web and the worker of a site its sender, and nothing to a site without', () => {
    for (const container of ['Web', 'Worker']) {
      expect(containerEnvs(siteA)[container]).toMatchObject({
        MAIL_TRANSPORT: 'ses',
        MAIL_FROM: 'City A <a@example.jp>',
        MAIL_REPLY_TO: 'help@city-a.example',
        SES_REGION: TEST_REGION,
      })
      expect(containerEnvs(siteB)[container]).not.toHaveProperty('MAIL_REPLY_TO')
      expect(containerEnvs(siteC)[container]).not.toHaveProperty('MAIL_TRANSPORT')
    }
  })

  it("lets a site's worker alone send, as that site's address alone", () => {
    for (const [template, address] of [
      [siteA, 'a@example.jp'],
      [siteB, 'b@example.jp'],
    ] as const) {
      const grants = sendGrants(template)
      expect(grants).toHaveLength(1)
      expect(grants[0]!.id).toMatch(/^WorkerService/)
      expect(grants[0]!.statement).toMatchObject({
        Action: ['ses:SendEmail', 'ses:SendRawEmail'],
        Condition: { StringEquals: { 'ses:FromAddress': address } },
      })
      expect(grants[0]!.statement.Resource).toHaveLength(2)
      expect(JSON.stringify(grants[0]!.statement.Resource)).toMatch(
        /:identity\/\*".*:configuration-set\/\*"/
      )
    }
    expect(sendGrants(siteC)).toEqual([])
  })
})

it('sends from a single-site environment too', () => {
  const template = stackTemplate(
    synthStage({
      scale: 'small',
      enableWaf: false,
      mailDomains: [{ name: 'example.jp', existing: true }],
      mail: { from: 'noreply@example.jp' },
    }),
    'KukanStack'
  )
  template.resourceCountIs('AWS::SES::EmailIdentity', 0)
  expect(containerEnvs(template).Worker.MAIL_FROM).toBe('noreply@example.jp')
  expect(sendGrants(template)).toHaveLength(1)
})

describe('mail settings refused at synth', () => {
  const resolve = (
    mail: SiteConfig['mail'],
    mailDomains: EnvironmentConfig['mailDomains'] = [{ name: 'example.jp' }]
  ) =>
    resolveSiteConfig(
      new cdk.App(),
      { account: TEST_ACCOUNT, postgresVersion: '18', mailDomains },
      { name: 'citya', enableWaf: false, mail }
    )

  it('takes a sender at a listed domain however it is cased, and lowercases the domain alone', () => {
    expect(resolve({ from: 'City <A.b@Example.JP>' }).mail?.address).toBe('A.b@example.jp')
  })

  it.each([
    ['a sender that is no address', { from: 'City A' }, undefined, /mail\.from/],
    ['a reply address that is none', { from: 'a@example.jp', replyTo: 'x' }, undefined, /replyTo/],
    ['a domain not listed', { from: 'a@example.com' }, undefined, /mailDomains does not list/],
    ['a subdomain of a listed one', { from: 'a@mail.example.jp' }, undefined, /does not list/],
    ['a domain that is not one', undefined, [{ name: 'https://example.jp' }], /not a domain name/],
    ['a domain listed twice', undefined, [{ name: 'a.jp' }, { name: 'A.jp' }], /twice/],
    [
      'records for a domain made elsewhere',
      undefined,
      [{ name: 'a.jp', existing: true, hostedZoneId: 'Z1' }],
      /drop hostedZoneId/,
    ],
  ])('refuses %s', (_, mail, domains, message) => {
    expect(() => resolve(mail, domains)).toThrow(message)
  })
})

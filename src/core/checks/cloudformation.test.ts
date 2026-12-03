import { describe, expect, it } from 'vitest'
import { buildProject } from '../model/build'
import { runChecks } from './index'
import { cloudformationSample } from '../../samples/cloudformation'

const run = (resources: string, ruleId: string, extra = '') =>
  runChecks(buildProject([{ path: 'template.yaml', content: `AWSTemplateFormatVersion: "2010-09-09"\n${extra}\nResources:\n${resources}` }])).filter((f) => f.ruleId === ruleId)
const ids = (fs: ReturnType<typeof run>) => fs.map((f) => `${f.nodeId}:${f.line}:${f.severity}`)

describe('CloudFormation sample', () => {
  it('has no findings (HTTPS-only ALB, private encrypted database, blocked bucket, scoped IAM)', () => {
    expect(runChecks(buildProject(cloudformationSample))).toEqual([])
  })
})

describe('cfn-open-ingress', () => {
  it('flags admin/database ports and all traffic open to the world, on inline and standalone rules', () => {
    const fs = run(
      `  Sg:
    Type: AWS::EC2::SecurityGroup
    Properties:
      GroupDescription: x
      SecurityGroupIngress:
        - { IpProtocol: tcp, FromPort: 22, ToPort: 22, CidrIp: 0.0.0.0/0 }
        - { IpProtocol: tcp, FromPort: 443, ToPort: 443, CidrIp: 0.0.0.0/0 }
        - { IpProtocol: tcp, FromPort: 8080, ToPort: 8080, CidrIpv6: ::/0 }
  Rule:
    Type: AWS::EC2::SecurityGroupIngress
    Properties:
      GroupId: !Ref Sg
      IpProtocol: "-1"
      CidrIp: 0.0.0.0/0`,
      'cfn-open-ingress',
    )
    expect(ids(fs)).toEqual(['cfn.Sg:9:high', 'cfn.Sg:12:high', 'cfn.Sg:11:medium'])
    expect(fs[0].title).toBe('SSH (22) open to the internet')
  })

  it('ignores web ports, private ranges, other security groups and references', () => {
    expect(
      run(
        `  Sg:
    Type: AWS::EC2::SecurityGroup
    Properties:
      SecurityGroupIngress:
        - { IpProtocol: tcp, FromPort: 80, ToPort: 80, CidrIp: 0.0.0.0/0 }
        - { IpProtocol: tcp, FromPort: 22, ToPort: 22, CidrIp: 10.0.0.0/8 }
        - { IpProtocol: tcp, FromPort: 5432, ToPort: 5432, SourceSecurityGroupId: sg-123 }
        - { IpProtocol: tcp, FromPort: 22, ToPort: 22, CidrIp: !Ref AllowedCidr }
        - { IpProtocol: icmp, FromPort: -1, ToPort: -1, CidrIp: 0.0.0.0/0 }`,
        'cfn-open-ingress',
        'Parameters:\n  AllowedCidr: { Type: String }',
      ),
    ).toEqual([])
  })
})

describe('cfn-s3-no-public-access-block', () => {
  it('flags a bucket without the block or with a flag switched off', () => {
    const fs = run(
      `  Plain:
    Type: AWS::S3::Bucket
  Open:
    Type: AWS::S3::Bucket
    Properties:
      PublicAccessBlockConfiguration:
        BlockPublicAcls: true
        BlockPublicPolicy: false
        IgnorePublicAcls: true
        RestrictPublicBuckets: true`,
      'cfn-s3-no-public-access-block',
    )
    expect(ids(fs)).toEqual(['cfn.Plain:4:low', 'cfn.Open:11:low'])
    expect(fs[1].title).toBe('S3 public access block switched off')
  })

  it('passes a fully blocked bucket and references', () => {
    expect(
      run(
        `  B:
    Type: AWS::S3::Bucket
    Properties:
      PublicAccessBlockConfiguration:
        BlockPublicAcls: true
        BlockPublicPolicy: !Ref Flag
        IgnorePublicAcls: true
        RestrictPublicBuckets: true`,
        'cfn-s3-no-public-access-block',
        'Parameters:\n  Flag: { Type: String }',
      ),
    ).toEqual([])
  })
})

describe('cfn-unencrypted-storage / cfn-db-public', () => {
  it('flags missing or false StorageEncrypted and PubliclyAccessible: true', () => {
    const res = `  Db:
    Type: AWS::RDS::DBInstance
    Properties:
      Engine: postgres
      PubliclyAccessible: true
  Cluster:
    Type: AWS::RDS::DBCluster
    Properties:
      Engine: aurora-postgresql
      StorageEncrypted: false`
    expect(ids(run(res, 'cfn-unencrypted-storage'))).toEqual(['cfn.Db:4:medium', 'cfn.Cluster:13:medium'])
    expect(ids(run(res, 'cfn-db-public'))).toEqual(['cfn.Db:8:high'])
  })

  it('passes encrypted, KMS, Aurora member instances, replicas and references', () => {
    const res = `  A:
    Type: AWS::RDS::DBInstance
    Properties: { StorageEncrypted: true, PubliclyAccessible: false }
  B:
    Type: AWS::RDS::DBInstance
    Properties: { KmsKeyId: !Ref Key }
  C:
    Type: AWS::RDS::DBInstance
    Properties: { DBClusterIdentifier: !Ref Cluster }
  D:
    Type: AWS::RDS::DBInstance
    Properties: { StorageEncrypted: !Ref Enc, PubliclyAccessible: !Ref Pub }
  Key:
    Type: AWS::KMS::Key
  Cluster:
    Type: AWS::RDS::DBCluster
    Properties: { StorageEncrypted: "true" }`
    const extra = 'Parameters:\n  Enc: { Type: String }\n  Pub: { Type: String }'
    expect(run(res, 'cfn-unencrypted-storage', extra)).toEqual([])
    expect(run(res, 'cfn-db-public', extra)).toEqual([])
  })
})

describe('cfn-iam-wildcard', () => {
  it('flags Action "*" on Resource "*" in roles, managed policies and SAM functions, and AdministratorAccess', () => {
    const fs = run(
      `  Role:
    Type: AWS::IAM::Role
    Properties:
      AssumeRolePolicyDocument: {}
      ManagedPolicyArns: [arn:aws:iam::aws:policy/AdministratorAccess]
      Policies:
        - PolicyName: all
          PolicyDocument:
            Statement:
              - { Effect: Allow, Action: "*", Resource: "*" }
  Managed:
    Type: AWS::IAM::ManagedPolicy
    Properties:
      PolicyDocument:
        Statement: [{ Effect: Allow, Action: ["*"], Resource: ["*"] }]
  Fn:
    Type: AWS::Serverless::Function
    Properties:
      Policies:
        - Statement: [{ Effect: Allow, Action: "*", Resource: "*" }]`,
      'cfn-iam-wildcard',
    )
    expect(ids(fs)).toEqual(['cfn.Role:8:high', 'cfn.Role:10:high', 'cfn.Managed:17:high', 'cfn.Fn:23:high'])
    expect(fs.find((f) => f.line === 8)?.title).toBe('AdministratorAccess attached')
  })

  it('passes scoped statements, Deny and SAM policy templates', () => {
    expect(
      run(
        `  Role:
    Type: AWS::IAM::Role
    Properties:
      Policies:
        - PolicyName: s3
          PolicyDocument:
            Statement:
              - { Effect: Allow, Action: "s3:*", Resource: "*" }
              - { Effect: Deny, Action: "*", Resource: "*" }
  Fn:
    Type: AWS::Serverless::Function
    Properties:
      Policies:
        - AWSLambdaBasicExecutionRole
        - S3ReadPolicy: { BucketName: x }`,
        'cfn-iam-wildcard',
      ),
    ).toEqual([])
  })
})

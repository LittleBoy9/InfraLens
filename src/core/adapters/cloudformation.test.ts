import { describe, expect, it } from 'vitest'
import { buildProject, nodeLabel, type SourceFile } from '../model/build'
import { computeView } from '../model/view'
import { detectFormat, looksLikeCloudFormation, WANTED_FILE } from './detect'
import { CFN_FUNCTIONS, cloudformationAdapter, parseTemplate, showValue } from './cloudformation'

const tpl = (resources: string, extra = '') => `AWSTemplateFormatVersion: "2010-09-09"
${extra}
Resources:
${resources}`
const build = (files: SourceFile[] | string) => buildProject(typeof files === 'string' ? [{ path: 'template.yaml', content: files }] : files)
const deps = (p: ReturnType<typeof buildProject>, id: string) => p.nodes.get(id)?.deps.map((d) => d.target) ?? []
const js = (yaml: string) => parseTemplate({ path: 't.yaml', content: yaml }).js

describe('short-form tags', () => {
  it('parse every short form to the same value as its long form', () => {
    const cases: [string, string][] = [
      ['!Ref Vpc', '{ Ref: Vpc }'],
      ['!Condition IsProd', '{ Condition: IsProd }'],
      ['!GetAtt Db.Endpoint.Address', '{ "Fn::GetAtt": [Db, Endpoint.Address] }'],
      ['!GetAtt [Db, Endpoint.Address]', '{ "Fn::GetAtt": [Db, Endpoint.Address] }'],
      ['!Sub "${Env}-app"', '{ "Fn::Sub": "${Env}-app" }'],
      ['!Sub ["${A}-x", { A: !Ref Z }]', '{ "Fn::Sub": ["${A}-x", { A: { Ref: Z } }] }'],
      ['!Join [",", [a, b]]', '{ "Fn::Join": [",", [a, b]] }'],
      ['!Select [0, !GetAZs ""]', '{ "Fn::Select": [0, { "Fn::GetAZs": "" }] }'],
      ['!Split [",", "a,b"]', '{ "Fn::Split": [",", "a,b"] }'],
      ['!If [IsProd, 3, 1]', '{ "Fn::If": [IsProd, 3, 1] }'],
      ['!Equals [!Ref Env, prod]', '{ "Fn::Equals": [{ Ref: Env }, prod] }'],
      ['!And [!Condition A, !Condition B]', '{ "Fn::And": [{ Condition: A }, { Condition: B }] }'],
      ['!Or [!Condition A, !Condition B]', '{ "Fn::Or": [{ Condition: A }, { Condition: B }] }'],
      ['!Not [!Equals [a, b]]', '{ "Fn::Not": [{ "Fn::Equals": [a, b] }] }'],
      ['!FindInMap [M, !Ref "AWS::Region", Ami]', '{ "Fn::FindInMap": [M, { Ref: "AWS::Region" }, Ami] }'],
      ['!ImportValue net-VpcId', '{ "Fn::ImportValue": net-VpcId }'],
      ['!ImportValue { "Fn::Sub": "${Net}-VpcId" }', '{ "Fn::ImportValue": { "Fn::Sub": "${Net}-VpcId" } }'],
      ['!GetAZs us-east-1', '{ "Fn::GetAZs": us-east-1 }'],
      ['!Base64 "#!/bin/bash"', '{ "Fn::Base64": "#!/bin/bash" }'],
      ['!Cidr [10.0.0.0/16, 4, 8]', '{ "Fn::Cidr": [10.0.0.0/16, 4, 8] }'],
      ['!Transform { Name: AWS::Include, Parameters: { Location: s3://b/x.yaml } }', '{ "Fn::Transform": { Name: "AWS::Include", Parameters: { Location: "s3://b/x.yaml" } } }'],
      ['!Length [a, b]', '{ "Fn::Length": [a, b] }'],
      ['!ToJsonString { a: 1 }', '{ "Fn::ToJsonString": { a: 1 } }'],
    ]
    for (const [short, long] of cases) expect(js(`V: ${short}`), short).toEqual(js(`V: ${long}`))
    // every function is covered above
    const tested = new Set(cases.map(([s]) => /^!(\w+)/.exec(s)![1]))
    expect([...tested].sort()).toEqual(Object.keys(CFN_FUNCTIONS).sort())
  })

  it('nests tags and accepts block sequences', () => {
    expect(js('V: !Sub\n  - "${A}.${B}"\n  - A: !Ref X\n    B: !GetAtt Y.Arn\n')).toEqual({ V: { 'Fn::Sub': ['${A}.${B}', { A: { Ref: 'X' }, B: { 'Fn::GetAtt': ['Y', 'Arn'] } }] } })
  })

  it('shows values in short form', () => {
    expect(showValue({ 'Fn::GetAtt': ['Db', 'Endpoint.Address'] })).toBe('!GetAtt Db.Endpoint.Address')
    expect(showValue({ Ref: 'Vpc' })).toBe('!Ref Vpc')
    expect(showValue({ 'Fn::Join': [',', [{ Ref: 'A' }, 'b']] })).toBe('!Join [",", [!Ref A, "b"]]')
  })
})

describe('detection', () => {
  it('claims CloudFormation and SAM templates (YAML, JSON, .template)', () => {
    expect(detectFormat({ path: 'template.yaml', content: tpl('  B:\n    Type: AWS::S3::Bucket\n') })).toBe('cloudformation')
    expect(detectFormat({ path: 'infra/stack.yml', content: 'Resources:\n  B:\n    Type: AWS::S3::Bucket\n' })).toBe('cloudformation')
    expect(detectFormat({ path: 'sam.yaml', content: 'Transform: AWS::Serverless-2016-10-31\nGlobals: {}\n' })).toBe('cloudformation')
    expect(detectFormat({ path: 'sam.yaml', content: 'Transform:\n  - AWS::Serverless-2016-10-31\n' })).toBe('cloudformation')
    expect(detectFormat({ path: 'cdk.out/App.template.json', content: '{\n  "Resources": {\n    "B": { "Type": "AWS::S3::Bucket" }\n  }\n}' })).toBe('cloudformation')
    expect(detectFormat({ path: 'vpc.template', content: '{ "AWSTemplateFormatVersion": "2010-09-09", "Resources": {} }' })).toBe('cloudformation')
    expect(detectFormat({ path: 'custom.yaml', content: 'Resources:\n  Seed:\n    Type: Custom::Seeder\n' })).toBe('cloudformation')
    // a CloudFormation template in a templates/ folder with a {{resolve:…}} dynamic reference is not a Helm template
    expect(detectFormat({ path: 'templates/db.yaml', content: tpl('  Db:\n    Type: AWS::RDS::DBInstance\n    Properties:\n      MasterUserPassword: "{{resolve:secretsmanager:db}}"\n') })).toBe('cloudformation')
    expect(WANTED_FILE('vpc.template')).toBe(true)
  })

  it('does not steal other formats', () => {
    expect(detectFormat({ path: 'compose.yaml', content: 'services:\n  web:\n    image: nginx\n' })).toBe('compose')
    expect(detectFormat({ path: 'k8s.yaml', content: 'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: x\ndata:\n  Type: AWS::S3::Bucket\n' })).toBe('kubernetes')
    // Serverless Framework: CloudFormation nested under a lowercase resources: key
    expect(detectFormat({ path: 'serverless.yml', content: 'service: x\nresources:\n  Resources:\n    B:\n      Type: AWS::S3::Bucket\n' })).toBeUndefined()
    // a workflow is GitHub Actions, never CloudFormation
    expect(detectFormat({ path: '.github/workflows/ci.yml', content: 'on: push\njobs:\n  b:\n    runs-on: ubuntu-latest\n' })).toBe('github-actions')
    expect(detectFormat({ path: 'notes.yaml', content: 'Resources:\n  - name: docs\n    Type: link\n' })).toBeUndefined()
    expect(detectFormat({ path: 'plan.json', content: '{"format_version":"1.2","planned_values":{"root_module":{}},"resource_changes":[{"type":"aws_cloudformation_stack","change":{"after":{"template_body":"{\\"Resources\\": {\\"B\\": {\\"Type\\": \\"AWS::S3::Bucket\\"}}}"}}}]}' })).toBe('tfplan')
    expect(detectFormat({ path: 'policy.json', content: '{ "Statement": [{ "Effect": "Allow", "Resource": "*" }] }' })).toBeUndefined()
    expect(detectFormat({ path: 'other.template', content: '<html>{{ name }}</html>' })).toBeUndefined()
    expect(looksLikeCloudFormation('Resources:\n  B:\n    Kind: AWS::S3::Bucket\n')).toBe(false)
  })
})

describe('references', () => {
  const p = build(
    tpl(
      `  Vpc:
    Type: AWS::EC2::VPC
    Properties:
      CidrBlock: !Ref Cidr
  Subnet:
    Type: AWS::EC2::Subnet
    Properties:
      VpcId: !Ref Vpc
      AvailabilityZone: !Select [0, !GetAZs { Ref: "AWS::Region" }]
  Role:
    Type: AWS::IAM::Role
    Properties:
      Path: !Sub "/\${AWS::StackName}/\${Vpc}/\${!Literal}"
      Description: !Sub ["\${Name} in \${Subnet.AvailabilityZone}", { Name: !Ref Cidr }]
  Fn:
    Type: AWS::Lambda::Function
    DependsOn: [Subnet, Role]
    Properties:
      Role: !GetAtt Role.Arn
      Description: !GetAtt [Subnet, AvailabilityZone]
      MemorySize: !FindInMap [Sizes, !Ref "AWS::Region", Mem]
      Timeout: !If [IsProd, 30, !Ref Missing]
  Extra:
    Type: AWS::SNS::Topic
    DependsOn: Ghost`,
      `Parameters:
  Cidr:
    Type: String
    Default: 10.0.0.0/16
Mappings:
  Sizes:
    us-east-1: { Mem: 512 }
Conditions:
  IsProd: !Equals [!Ref Cidr, prod]`,
    ),
  )

  it('links Ref, GetAtt (both forms), Sub (both forms) and ignores pseudo parameters and ${!Literal}', () => {
    expect(deps(p, 'cfn.Vpc')).toEqual(['cfn.param.Cidr'])
    expect(deps(p, 'cfn.Subnet')).toEqual(['cfn.Vpc'])
    expect(deps(p, 'cfn.Role')).toEqual(['cfn.Vpc', 'cfn.Subnet', 'cfn.param.Cidr'])
    const fn = p.nodes.get('cfn.Fn')!
    expect(fn.deps.find((d) => d.via === 'Role')).toEqual({ target: 'cfn.Role', via: 'Role', attr: 'Arn', explicit: false })
    expect(fn.deps.find((d) => d.via === 'Description')?.attr).toBe('AvailabilityZone')
  })

  it('DependsOn (string or list) is explicit; unknown names are unresolved', () => {
    const fn = p.nodes.get('cfn.Fn')!
    expect(fn.deps.filter((d) => d.explicit).map((d) => d.target)).toEqual(['cfn.Subnet', 'cfn.Role'])
    expect(p.unresolved).toEqual([
      { from: 'cfn.Fn', ref: 'Ref Missing (not defined in template.yaml)' },
      { from: 'cfn.Extra', ref: 'DependsOn Ghost (not defined in template.yaml)' },
    ])
  })

  it('mappings and conditions are helper values, visible only in the Detailed view', () => {
    expect(deps(p, 'cfn.Fn')).toEqual(expect.arrayContaining(['cfn.mapping.Sizes', 'cfn.condition.IsProd']))
    expect(deps(p, 'cfn.condition.IsProd')).toEqual(['cfn.param.Cidr'])
    expect(p.nodes.get('cfn.condition.IsProd')?.kind).toBe('local')
    const easy = computeView(p, 'easy').nodes.map((n) => n.id)
    expect(easy).not.toContain('cfn.mapping.Sizes')
    expect(computeView(p, 'detailed').nodes.map((n) => n.id)).toContain('cfn.condition.IsProd')
  })

  it('orders the deploy in waves and uses CloudFormation wording', () => {
    expect(p.waves).toEqual([['cfn.Extra', 'cfn.Vpc'], ['cfn.Subnet'], ['cfn.Role'], ['cfn.Fn']])
    expect(p.verbs.upCmd).toBe('aws cloudformation deploy')
    expect(p.verbs.doing).toBe('Creating')
  })
})

describe('parameters, conditions, secrets', () => {
  const p = build(
    tpl(
      `  Db:
    Type: AWS::RDS::DBInstance
    Condition: IsProd
    DeletionPolicy: Retain
    Properties:
      MasterUsername: admin
      MasterUserPassword: hunter2-literal
      Tags:
        - Key: team
          Value: shop`,
      `Parameters:
  Env: { Type: String, AllowedValues: [dev, prod] }
  Token:
    Type: String
    NoEcho: true
    Default: abc123
Conditions:
  IsProd: !Equals [!Ref Env, prod]`,
    ),
  )

  it('parameters are variables with defaults, required hints and NoEcho masking', () => {
    expect(p.nodes.get('cfn.param.Env')?.requiredHint).toBeTruthy()
    expect(p.nodes.get('cfn.param.Env')?.attributes.find((a) => a.name === 'AllowedValues')?.expr).toBe('["dev", "prod"]')
    const tok = p.nodes.get('cfn.param.Token')!
    expect(tok.secret).toBe(true)
    expect(tok.value).toBe('••••')
    expect(tok.attributes.find((a) => a.name === 'Default')?.expr).toBe('"••••"')
    expect(tok.maskLines).toEqual([7])
  })

  it('a resource Condition becomes a note and a dep; literal secrets are masked', () => {
    const db = p.nodes.get('cfn.Db')!
    expect(db.notes).toEqual(['Only created when the condition IsProd is true.', 'DeletionPolicy Retain: kept (not deleted) when the stack is deleted.'])
    expect(db.deps.find((d) => d.via === 'Condition')?.target).toBe('cfn.condition.IsProd')
    expect(db.attributes.find((a) => a.name === 'MasterUserPassword')?.expr).toBe('"••••"')
    expect(db.maskLines).toEqual([17])
    expect(db.attributes.find((a) => a.name === 'MasterUsername')?.expr).toBe('"admin"')
  })
})

describe('nested stacks', () => {
  const files: SourceFile[] = [
    {
      path: 'stacks/root.yaml',
      content: tpl(`  Network:
    Type: AWS::CloudFormation::Stack
    Properties:
      TemplateURL: ./network.yaml
      Parameters:
        Cidr: !Ref RootCidr
  App:
    Type: AWS::ECS::Cluster
    Properties:
      ClusterName: !GetAtt Network.Outputs.VpcId
  Remote:
    Type: AWS::CloudFormation::Stack
    Properties:
      TemplateURL: https://s3.amazonaws.com/bucket/missing.yaml`, 'Parameters:\n  RootCidr: { Type: String, Default: 10.1.0.0/16 }'),
    },
    {
      path: 'stacks/network.yaml',
      content: tpl(`  Vpc:
    Type: AWS::EC2::VPC
    Properties:
      CidrBlock: !Ref Cidr`, `Parameters:
  Cidr: { Type: String }
Outputs:
  VpcId:
    Value: !Ref Vpc`),
    },
  ]
  const p = build(files)

  it('expands a local TemplateURL into a box; the child template is not a root of its own', () => {
    const stack = p.nodes.get('cfn.Network')!
    expect(stack.kind).toBe('module')
    expect(stack.expanded).toBe(true)
    expect(stack.source).toBe('stacks/network.yaml')
    expect(p.nodes.get('cfn.Network.Vpc')?.moduleId).toBe('cfn.Network')
    expect(p.nodes.has('cfn.Vpc')).toBe(false)
    expect(p.errors).toEqual([])
  })

  it('wires parameters in and outputs out', () => {
    const cidr = p.nodes.get('cfn.Network.param.Cidr')!
    expect(cidr.deps.map((d) => d.target)).toEqual(['cfn.param.RootCidr'])
    expect(cidr.value).toBe('!Ref RootCidr')
    expect(cidr.requiredHint).toBeUndefined()
    expect(deps(p, 'cfn.App')).toEqual(['cfn.Network.output.VpcId'])
    expect(p.nodes.get('cfn.App')?.wave).toBe(1)
    expect(nodeLabel(p, 'cfn.Network.Vpc')).toBe('Network › Vpc')
    expect(nodeLabel(p, 'cfn.Network.param.Cidr')).toBe('Network › param Cidr')
  })

  it('a stack whose template is not uploaded stays one block with a note', () => {
    const r = p.nodes.get('cfn.Remote')!
    expect(r.kind).toBe('resource')
    expect(r.notes?.[0]).toMatch(/not in the upload/)
  })
})

describe('Fn::ImportValue across templates', () => {
  const net = { path: 'network.yaml', content: tpl('  Vpc:\n    Type: AWS::EC2::VPC', 'Outputs:\n  VpcId:\n    Value: !Ref Vpc\n    Export:\n      Name: !Sub "${AWS::StackName}-VpcId"\n  Literal:\n    Value: !Ref Vpc\n    Export: { Name: shared-vpc }') }
  const app = {
    path: 'app.yaml',
    content: tpl(
      `  Sg:
    Type: AWS::EC2::SecurityGroup
    Properties:
      VpcId: !ImportValue
        Fn::Sub: "\${NetworkStack}-VpcId"
  Sg2:
    Type: AWS::EC2::SecurityGroup
    Properties:
      VpcId: !ImportValue shared-vpc
  Sg3:
    Type: AWS::EC2::SecurityGroup
    Properties:
      VpcId: !ImportValue someone-else`,
      'Parameters:\n  NetworkStack: { Type: String, Default: network }',
    ),
  }
  const p = build([net, app])

  it('links importer → exporting output (Sub with StackName wildcard, literal names), ids prefixed by file', () => {
    expect(deps(p, 'app.yaml#cfn.Sg')).toEqual(['app.yaml#cfn.param.NetworkStack', 'network.yaml#cfn.output.VpcId'])
    expect(deps(p, 'app.yaml#cfn.Sg2')).toEqual(['network.yaml#cfn.output.Literal'])
    expect(p.nodes.get('app.yaml#cfn.Sg')?.wave).toBe(1)
    expect(p.unresolved).toEqual([{ from: 'app.yaml#cfn.Sg3', ref: 'Fn::ImportValue someone-else (no uploaded template exports it; another stack must)' }])
    expect(nodeLabel(p, 'app.yaml#cfn.Sg')).toBe('app.yaml › Sg')
  })
})

describe('JSON templates', () => {
  const content = `{
  "AWSTemplateFormatVersion": "2010-09-09",
  "Resources": {
    "Bucket": {
      "Type": "AWS::S3::Bucket"
    },
    "Policy": {
      "Type": "AWS::S3::BucketPolicy",
      "Properties": {
        "Bucket": { "Ref": "Bucket" },
        "PolicyDocument": { "Statement": [{ "Effect": "Allow", "Resource": { "Fn::Sub": "\${Bucket.Arn}/*" } }] }
      }
    }
  }
}`
  it('parses with line numbers and the same references', () => {
    const p = build([{ path: 'stack.template.json', content }])
    expect(p.formats).toEqual(['cloudformation'])
    expect(p.nodes.get('cfn.Bucket')).toMatchObject({ line: 4, endLine: 6, friendly: 'S3 Bucket' })
    expect(p.nodes.get('cfn.Policy')).toMatchObject({ line: 7, endLine: 13 })
    expect(p.nodes.get('cfn.Policy')?.deps.map((d) => `${d.target} ${d.via}`)).toEqual(['cfn.Bucket Bucket', 'cfn.Bucket PolicyDocument'])
  })

  it('reports malformed templates instead of crashing', () => {
    const r = cloudformationAdapter([{ path: 'bad.json', content: '{ "AWSTemplateFormatVersion": "2010-09-09", "Resources": { "B": ' }])
    expect(r.nodes).toEqual([])
    expect(r.errors.length).toBeGreaterThan(0)
    const r2 = cloudformationAdapter([{ path: 'x.yaml', content: tpl('  NoType:\n    Properties: {}') }])
    expect(r2.errors.map((e) => e.message)).toEqual(['Resource NoType has no Type: skipped.'])
  })
})

describe('SAM', () => {
  const p = build(`Transform: AWS::Serverless-2016-10-31
Resources:
  Api:
    Type: AWS::Serverless::Api
    Properties:
      StageName: prod
  Table:
    Type: AWS::Serverless::SimpleTable
  Queue:
    Type: AWS::SQS::Queue
  ListFn:
    Type: AWS::Serverless::Function
    Properties:
      Handler: app.list
      Policies:
        - DynamoDBReadPolicy: { TableName: !Ref Table }
      Events:
        List:
          Type: Api
          Properties: { Path: /items, Method: get }
        Jobs:
          Type: SQS
          Properties: { Queue: !GetAtt Queue.Arn }
  AdminFn:
    Type: AWS::Serverless::Function
    Properties:
      Handler: app.admin
      Events:
        Admin:
          Type: Api
          Properties: { RestApiId: !Ref Api, Path: /admin, Method: post }
  Perm:
    Type: AWS::IAM::Policy
    Properties:
      Roles: [!Ref ListFnRole]
      PolicyName: x
      PolicyDocument: {}
Outputs:
  Url:
    Value: !Sub "https://\${ServerlessRestApi}.execute-api.\${AWS::Region}.amazonaws.com/Prod"
`)

  it('adds the implicit API for events without RestApiId; APIs depend on their functions', () => {
    const implicit = p.nodes.get('cfn.ServerlessRestApi')!
    expect(implicit).toMatchObject({ implicit: true, type: 'AWS::Serverless::Api' })
    expect(implicit.deps).toEqual([{ target: 'cfn.ListFn', via: 'get /items', explicit: false }])
    expect(deps(p, 'cfn.Api')).toEqual(['cfn.AdminFn'])
    expect(deps(p, 'cfn.AdminFn')).toEqual([])
    expect(deps(p, 'cfn.ListFn')).toEqual(['cfn.Table', 'cfn.Queue'])
  })

  it('resolves SAM-generated names and uses sam wording', () => {
    expect(deps(p, 'cfn.Perm')).toEqual(['cfn.ListFn'])
    expect(deps(p, 'cfn.output.Url')).toEqual(['cfn.ServerlessRestApi'])
    expect(p.unresolved).toEqual([])
    expect(p.verbs.upCmd).toBe('sam deploy')
    expect(p.nodes.get('cfn.ListFn')?.friendly).toBe('Serverless Function')
  })
})

describe('Easy view', () => {
  it('turns attachments/associations into edges and nests subnets in the VPC', () => {
    const p = build(
      tpl(`  Vpc:
    Type: AWS::EC2::VPC
  Igw:
    Type: AWS::EC2::InternetGateway
  Attach:
    Type: AWS::EC2::VPCGatewayAttachment
    Properties:
      VpcId: !Ref Vpc
      InternetGatewayId: !Ref Igw
  Subnet:
    Type: AWS::EC2::Subnet
    Properties:
      VpcId: !Ref Vpc
  Rt:
    Type: AWS::EC2::RouteTable
    Properties:
      VpcId: !Ref Vpc
  Assoc:
    Type: AWS::EC2::SubnetRouteTableAssociation
    Properties:
      SubnetId: !Ref Subnet
      RouteTableId: !Ref Rt`),
    )
    const v = computeView(p, 'easy')
    expect(v.nodes.map((n) => n.id)).not.toContain('cfn.Attach')
    expect(v.nodes.find((n) => n.id === 'cfn.Subnet')?.parent).toBe('cfn.Vpc')
    expect(v.edges.filter((e) => e.style === 'glue').map((e) => `${e.source}->${e.target} ${e.labels[0]}`).sort()).toEqual(['cfn.Rt->cfn.Subnet association', 'cfn.Vpc->cfn.Igw attachment'])
  })
})

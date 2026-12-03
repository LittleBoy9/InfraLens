/**
 * Knowledge about resource types: category, friendly name, plain-English
 * description. Exact entries cover the most common types; regex rules cover
 * the long tail across AWS / Azure / GCP / Kubernetes and friends.
 */

export type Category =
  | 'network'
  | 'compute'
  | 'container'
  | 'serverless'
  | 'storage'
  | 'database'
  | 'security'
  | 'identity'
  | 'messaging'
  | 'monitoring'
  | 'dns'
  | 'loadbalancer'
  | 'analytics'
  | 'utility'
  | 'other'

export interface CategoryInfo {
  label: string
  /** CSS variable name holding the color */
  color: string
  icon: string
}

export const CATEGORIES: Record<Category, CategoryInfo> = {
  network: { label: 'Networking', color: 'var(--c-network)', icon: 'Network' },
  loadbalancer: { label: 'Load balancing', color: 'var(--c-lb)', icon: 'Shuffle' },
  compute: { label: 'Compute', color: 'var(--c-compute)', icon: 'Server' },
  container: { label: 'Containers', color: 'var(--c-container)', icon: 'Container' },
  serverless: { label: 'Serverless', color: 'var(--c-serverless)', icon: 'Zap' },
  storage: { label: 'Storage', color: 'var(--c-storage)', icon: 'HardDrive' },
  database: { label: 'Databases', color: 'var(--c-database)', icon: 'Database' },
  security: { label: 'Security', color: 'var(--c-security)', icon: 'Shield' },
  identity: { label: 'Identity & access', color: 'var(--c-identity)', icon: 'KeyRound' },
  messaging: { label: 'Messaging', color: 'var(--c-messaging)', icon: 'MessageSquare' },
  monitoring: { label: 'Monitoring', color: 'var(--c-monitoring)', icon: 'Activity' },
  dns: { label: 'DNS & CDN', color: 'var(--c-dns)', icon: 'Globe' },
  analytics: { label: 'Analytics', color: 'var(--c-analytics)', icon: 'ChartBar' },
  utility: { label: 'Helpers', color: 'var(--c-utility)', icon: 'Cog' },
  other: { label: 'Other', color: 'var(--c-other)', icon: 'Box' },
}

interface Entry {
  name: string
  cat: Category
  desc: string
  icon?: string
}

const EXACT: Record<string, Entry> = {
  // ---------------- AWS networking
  aws_vpc: { name: 'VPC', cat: 'network', desc: 'A Virtual Private Cloud: your own isolated private network in AWS. Subnets, gateways and most resources live inside it.', icon: 'Cloud' },
  aws_subnet: { name: 'Subnet', cat: 'network', desc: 'A slice of the VPC IP range in one Availability Zone. Public subnets route to the internet; private subnets do not.', icon: 'LayoutGrid' },
  aws_internet_gateway: { name: 'Internet Gateway', cat: 'network', desc: 'The door between the VPC and the public internet. Public subnets route 0.0.0.0/0 through it.', icon: 'Globe' },
  aws_nat_gateway: { name: 'NAT Gateway', cat: 'network', desc: 'Lets resources in private subnets reach the internet (e.g. to download updates) without being reachable from it.', icon: 'Router' },
  aws_eip: { name: 'Elastic IP', cat: 'network', desc: 'A static public IPv4 address you can attach to an instance or NAT gateway.', icon: 'Hash' },
  aws_route_table: { name: 'Route Table', cat: 'network', desc: 'A set of rules deciding where network traffic from a subnet is sent.', icon: 'Waypoints' },
  aws_route: { name: 'Route', cat: 'network', desc: 'A single routing rule (destination → target) inside a route table.', icon: 'Waypoints' },
  aws_route_table_association: { name: 'Route Table Association', cat: 'network', desc: 'Connects a subnet to a route table so the subnet uses those routes.', icon: 'Link2' },
  aws_vpc_endpoint: { name: 'VPC Endpoint', cat: 'network', desc: 'Private connection from the VPC to an AWS service without going over the internet.', icon: 'Plug' },
  aws_vpc_peering_connection: { name: 'VPC Peering', cat: 'network', desc: 'Connects two VPCs so they can talk privately.', icon: 'Link2' },
  aws_network_acl: { name: 'Network ACL', cat: 'security', desc: 'Stateless firewall rules applied at the subnet level.', icon: 'Shield' },
  aws_security_group: { name: 'Security Group', cat: 'security', desc: 'A virtual firewall for resources: ingress rules say who can connect in, egress rules say where it can connect out.', icon: 'Shield' },
  aws_security_group_rule: { name: 'Security Group Rule', cat: 'security', desc: 'A single inbound or outbound rule attached to a security group.', icon: 'Shield' },
  aws_vpc_security_group_ingress_rule: { name: 'SG Ingress Rule', cat: 'security', desc: 'An inbound rule attached to a security group.', icon: 'Shield' },
  aws_vpc_security_group_egress_rule: { name: 'SG Egress Rule', cat: 'security', desc: 'An outbound rule attached to a security group.', icon: 'Shield' },
  // ---------------- AWS compute
  aws_instance: { name: 'EC2 Instance', cat: 'compute', desc: 'A virtual server (VM) running in AWS.', icon: 'Server' },
  aws_launch_template: { name: 'Launch Template', cat: 'compute', desc: 'A blueprint for EC2 instances (AMI, size, network, user-data) used by Auto Scaling.', icon: 'FileCode' },
  aws_autoscaling_group: { name: 'Auto Scaling Group', cat: 'compute', desc: 'Keeps the right number of EC2 instances running, replacing unhealthy ones and scaling with load.', icon: 'Boxes' },
  aws_key_pair: { name: 'Key Pair', cat: 'security', desc: 'An SSH key used to log in to EC2 instances.', icon: 'KeyRound' },
  aws_lambda_function: { name: 'Lambda Function', cat: 'serverless', desc: 'Runs your code on demand without managing servers; billed per invocation.', icon: 'Zap' },
  aws_lambda_permission: { name: 'Lambda Permission', cat: 'identity', desc: 'Allows another AWS service (e.g. API Gateway, S3) to invoke a Lambda function.', icon: 'KeyRound' },
  aws_ecs_cluster: { name: 'ECS Cluster', cat: 'container', desc: 'A logical group where ECS container services and tasks run.', icon: 'Boxes' },
  aws_ecs_service: { name: 'ECS Service', cat: 'container', desc: 'Keeps a desired number of container tasks running and registers them with a load balancer.', icon: 'Container' },
  aws_ecs_task_definition: { name: 'ECS Task Definition', cat: 'container', desc: 'Blueprint describing which containers to run, CPU/memory, ports and env vars.', icon: 'FileCode' },
  aws_ecr_repository: { name: 'ECR Repository', cat: 'container', desc: 'A private Docker image registry.', icon: 'Package' },
  aws_eks_cluster: { name: 'EKS Cluster', cat: 'container', desc: 'A managed Kubernetes control plane.', icon: 'Boxes' },
  aws_eks_node_group: { name: 'EKS Node Group', cat: 'container', desc: 'A group of EC2 worker nodes that run Kubernetes pods for an EKS cluster.', icon: 'Server' },
  // ---------------- AWS LB
  aws_lb: { name: 'Load Balancer', cat: 'loadbalancer', desc: 'Spreads incoming traffic across multiple targets (instances, containers, IPs).', icon: 'Shuffle' },
  aws_alb: { name: 'Application Load Balancer', cat: 'loadbalancer', desc: 'An HTTP/HTTPS load balancer.', icon: 'Shuffle' },
  aws_lb_target_group: { name: 'Target Group', cat: 'loadbalancer', desc: 'The set of backends (with health checks) that a load balancer forwards traffic to.', icon: 'Boxes' },
  aws_lb_listener: { name: 'LB Listener', cat: 'loadbalancer', desc: 'Listens on a port/protocol on the load balancer and forwards requests to a target group.', icon: 'Plug' },
  aws_lb_listener_rule: { name: 'Listener Rule', cat: 'loadbalancer', desc: 'Routes requests matching a path/host to a specific target group.', icon: 'Waypoints' },
  aws_lb_target_group_attachment: { name: 'Target Attachment', cat: 'loadbalancer', desc: 'Registers an instance/IP into a target group.', icon: 'Link2' },
  // ---------------- AWS storage / db
  aws_s3_bucket: { name: 'S3 Bucket', cat: 'storage', desc: 'Object storage for files, backups, static assets and logs.', icon: 'Package' },
  aws_s3_bucket_versioning: { name: 'S3 Versioning', cat: 'storage', desc: 'Keeps old versions of objects so deletes/overwrites can be undone.', icon: 'Layers' },
  aws_s3_bucket_policy: { name: 'S3 Bucket Policy', cat: 'identity', desc: 'Defines who may access the bucket and how.', icon: 'KeyRound' },
  aws_s3_bucket_public_access_block: { name: 'S3 Public Access Block', cat: 'security', desc: 'Guard rails that prevent the bucket from being made public.', icon: 'Lock' },
  aws_s3_bucket_server_side_encryption_configuration: { name: 'S3 Encryption', cat: 'security', desc: 'Encrypts objects at rest in the bucket.', icon: 'Lock' },
  aws_s3_object: { name: 'S3 Object', cat: 'storage', desc: 'A file uploaded to an S3 bucket.', icon: 'FileText' },
  aws_ebs_volume: { name: 'EBS Volume', cat: 'storage', desc: 'A block storage disk attached to an EC2 instance.', icon: 'HardDrive' },
  aws_efs_file_system: { name: 'EFS File System', cat: 'storage', desc: 'A shared network file system (NFS) multiple instances can mount.', icon: 'HardDrive' },
  aws_db_instance: { name: 'RDS Database', cat: 'database', desc: 'A managed relational database (PostgreSQL, MySQL, …) with backups and patching handled by AWS.', icon: 'Database' },
  aws_db_subnet_group: { name: 'DB Subnet Group', cat: 'database', desc: 'Tells RDS which (usually private) subnets the database may be placed in.', icon: 'LayoutGrid' },
  aws_rds_cluster: { name: 'Aurora Cluster', cat: 'database', desc: 'A managed Aurora database cluster.', icon: 'Database' },
  aws_dynamodb_table: { name: 'DynamoDB Table', cat: 'database', desc: 'A fully-managed serverless NoSQL key-value table.', icon: 'Database' },
  aws_elasticache_cluster: { name: 'ElastiCache', cat: 'database', desc: 'Managed Redis/Memcached in-memory cache.', icon: 'Database' },
  // ---------------- AWS identity
  aws_iam_role: { name: 'IAM Role', cat: 'identity', desc: 'An identity with permissions that AWS services (EC2, Lambda, …) can assume.', icon: 'KeyRound' },
  aws_iam_policy: { name: 'IAM Policy', cat: 'identity', desc: 'A JSON document listing allowed/denied actions on resources.', icon: 'FileText' },
  aws_iam_role_policy: { name: 'IAM Inline Policy', cat: 'identity', desc: 'A policy embedded directly in a role.', icon: 'FileText' },
  aws_iam_role_policy_attachment: { name: 'Policy Attachment', cat: 'identity', desc: 'Attaches a managed policy to a role, granting its permissions.', icon: 'Link2' },
  aws_iam_instance_profile: { name: 'Instance Profile', cat: 'identity', desc: 'Wraps an IAM role so EC2 instances can use it.', icon: 'KeyRound' },
  aws_iam_user: { name: 'IAM User', cat: 'identity', desc: 'A person or application identity with long-term credentials.', icon: 'KeyRound' },
  aws_kms_key: { name: 'KMS Key', cat: 'security', desc: 'An encryption key managed by AWS KMS.', icon: 'Lock' },
  aws_secretsmanager_secret: { name: 'Secret', cat: 'security', desc: 'Securely stores a secret such as a DB password or API key.', icon: 'Lock' },
  aws_acm_certificate: { name: 'TLS Certificate', cat: 'security', desc: 'An SSL/TLS certificate for HTTPS.', icon: 'Lock' },
  // ---------------- AWS messaging / monitoring / dns
  aws_sqs_queue: { name: 'SQS Queue', cat: 'messaging', desc: 'A message queue that decouples producers from consumers.', icon: 'MessageSquare' },
  aws_sns_topic: { name: 'SNS Topic', cat: 'messaging', desc: 'Pub/sub topic that fans out notifications (email, SMS, queues, Lambda).', icon: 'Bell' },
  aws_sns_topic_subscription: { name: 'SNS Subscription', cat: 'messaging', desc: 'Subscribes an endpoint (email, queue, Lambda) to an SNS topic.', icon: 'Link2' },
  aws_cloudwatch_log_group: { name: 'Log Group', cat: 'monitoring', desc: 'A container for application/service logs in CloudWatch.', icon: 'FileText' },
  aws_cloudwatch_metric_alarm: { name: 'CloudWatch Alarm', cat: 'monitoring', desc: 'Watches a metric and triggers an action (e.g. notify, scale) when a threshold is crossed.', icon: 'Siren' },
  aws_cloudwatch_event_rule: { name: 'EventBridge Rule', cat: 'messaging', desc: 'Triggers targets on a schedule or on matching events.', icon: 'Timer' },
  aws_route53_zone: { name: 'Route 53 Zone', cat: 'dns', desc: 'A DNS zone (domain) hosted in Route 53.', icon: 'Globe' },
  aws_route53_record: { name: 'DNS Record', cat: 'dns', desc: 'A DNS record (A, CNAME, …) pointing a name at a resource.', icon: 'Globe' },
  aws_cloudfront_distribution: { name: 'CloudFront CDN', cat: 'dns', desc: 'A global CDN that caches content close to users.', icon: 'Globe' },
  aws_api_gateway_rest_api: { name: 'API Gateway', cat: 'serverless', desc: 'A managed HTTP API front door.', icon: 'Plug' },
  aws_apigatewayv2_api: { name: 'HTTP API', cat: 'serverless', desc: 'A managed HTTP/WebSocket API front door.', icon: 'Plug' },
  // ---------------- Azure
  azurerm_resource_group: { name: 'Resource Group', cat: 'other', desc: 'A folder that groups related Azure resources so they can be managed (and deleted) together.', icon: 'FolderOpen' },
  azurerm_virtual_network: { name: 'Virtual Network', cat: 'network', desc: 'Your private network in Azure (VNet).', icon: 'Cloud' },
  azurerm_subnet: { name: 'Subnet', cat: 'network', desc: 'A range of IPs inside a VNet where resources are placed.', icon: 'LayoutGrid' },
  azurerm_network_security_group: { name: 'Network Security Group', cat: 'security', desc: 'Firewall rules controlling traffic in/out of subnets or NICs.', icon: 'Shield' },
  azurerm_subnet_network_security_group_association: { name: 'NSG Association', cat: 'security', desc: 'Applies a network security group to a subnet.', icon: 'Link2' },
  azurerm_public_ip: { name: 'Public IP', cat: 'network', desc: 'A public IP address.', icon: 'Hash' },
  azurerm_network_interface: { name: 'Network Interface', cat: 'network', desc: 'A virtual NIC that connects a VM to a subnet.', icon: 'Plug' },
  azurerm_linux_virtual_machine: { name: 'Linux VM', cat: 'compute', desc: 'A Linux virtual machine.', icon: 'Server' },
  azurerm_windows_virtual_machine: { name: 'Windows VM', cat: 'compute', desc: 'A Windows virtual machine.', icon: 'Server' },
  azurerm_kubernetes_cluster: { name: 'AKS Cluster', cat: 'container', desc: 'A managed Kubernetes cluster (AKS).', icon: 'Boxes' },
  azurerm_container_registry: { name: 'Container Registry', cat: 'container', desc: 'A private Docker image registry (ACR).', icon: 'Package' },
  azurerm_storage_account: { name: 'Storage Account', cat: 'storage', desc: 'Azure storage for blobs, files, queues and tables.', icon: 'HardDrive' },
  azurerm_storage_container: { name: 'Blob Container', cat: 'storage', desc: 'A container (like a folder) for blobs inside a storage account.', icon: 'Package' },
  azurerm_key_vault: { name: 'Key Vault', cat: 'security', desc: 'Securely stores secrets, keys and certificates.', icon: 'Lock' },
  azurerm_key_vault_secret: { name: 'Key Vault Secret', cat: 'security', desc: 'A secret value stored in Key Vault.', icon: 'Lock' },
  azurerm_postgresql_flexible_server: { name: 'PostgreSQL Server', cat: 'database', desc: 'Managed PostgreSQL database server.', icon: 'Database' },
  azurerm_postgresql_flexible_server_database: { name: 'PostgreSQL DB', cat: 'database', desc: 'A database inside a PostgreSQL flexible server.', icon: 'Database' },
  azurerm_mssql_server: { name: 'SQL Server', cat: 'database', desc: 'Managed Microsoft SQL server.', icon: 'Database' },
  azurerm_log_analytics_workspace: { name: 'Log Analytics', cat: 'monitoring', desc: 'Central place where logs and metrics are collected and queried.', icon: 'Activity' },
  azurerm_application_insights: { name: 'App Insights', cat: 'monitoring', desc: 'Application performance monitoring.', icon: 'Activity' },
  azurerm_user_assigned_identity: { name: 'Managed Identity', cat: 'identity', desc: 'An Azure AD identity that resources use to access other services without passwords.', icon: 'KeyRound' },
  azurerm_role_assignment: { name: 'Role Assignment', cat: 'identity', desc: 'Grants an identity a role (permissions) on a scope.', icon: 'Link2' },
  azurerm_service_plan: { name: 'App Service Plan', cat: 'compute', desc: 'The compute capacity that hosts App Service web apps/functions.', icon: 'Server' },
  azurerm_linux_web_app: { name: 'Web App', cat: 'serverless', desc: 'A managed web application (App Service).', icon: 'Globe' },
  azurerm_private_dns_zone: { name: 'Private DNS Zone', cat: 'dns', desc: 'DNS zone resolvable only inside linked VNets.', icon: 'Globe' },
  // ---------------- GCP
  google_project_service: { name: 'Enabled API', cat: 'utility', desc: 'Turns on a Google Cloud API for the project.', icon: 'Plug' },
  google_compute_network: { name: 'VPC Network', cat: 'network', desc: 'A global private network in GCP.', icon: 'Cloud' },
  google_compute_subnetwork: { name: 'Subnetwork', cat: 'network', desc: 'A regional IP range inside a VPC network.', icon: 'LayoutGrid' },
  google_compute_firewall: { name: 'Firewall Rule', cat: 'security', desc: 'Allows or denies traffic to instances in the network.', icon: 'Shield' },
  google_compute_router: { name: 'Cloud Router', cat: 'network', desc: 'Dynamic routing; used by Cloud NAT.', icon: 'Router' },
  google_compute_router_nat: { name: 'Cloud NAT', cat: 'network', desc: 'Outbound internet access for private instances.', icon: 'Router' },
  google_compute_instance: { name: 'Compute Instance', cat: 'compute', desc: 'A virtual machine on Google Compute Engine.', icon: 'Server' },
  google_container_cluster: { name: 'GKE Cluster', cat: 'container', desc: 'A managed Kubernetes cluster (GKE).', icon: 'Boxes' },
  google_container_node_pool: { name: 'GKE Node Pool', cat: 'container', desc: 'Worker VMs that run pods for a GKE cluster.', icon: 'Server' },
  google_cloud_run_v2_service: { name: 'Cloud Run Service', cat: 'serverless', desc: 'Runs a container on demand, scaling to zero when idle.', icon: 'Zap' },
  google_cloud_run_service: { name: 'Cloud Run Service', cat: 'serverless', desc: 'Runs a container on demand, scaling to zero when idle.', icon: 'Zap' },
  google_cloudfunctions2_function: { name: 'Cloud Function', cat: 'serverless', desc: 'Runs a function in response to HTTP or events.', icon: 'Zap' },
  google_storage_bucket: { name: 'Cloud Storage Bucket', cat: 'storage', desc: 'Object storage for files.', icon: 'Package' },
  google_sql_database_instance: { name: 'Cloud SQL Instance', cat: 'database', desc: 'A managed PostgreSQL/MySQL server.', icon: 'Database' },
  google_sql_database: { name: 'Cloud SQL Database', cat: 'database', desc: 'A database inside a Cloud SQL instance.', icon: 'Database' },
  google_sql_user: { name: 'Cloud SQL User', cat: 'identity', desc: 'A login user for Cloud SQL.', icon: 'KeyRound' },
  google_pubsub_topic: { name: 'Pub/Sub Topic', cat: 'messaging', desc: 'A message topic publishers send to.', icon: 'Bell' },
  google_pubsub_subscription: { name: 'Pub/Sub Subscription', cat: 'messaging', desc: 'Delivers messages from a topic to a subscriber.', icon: 'MessageSquare' },
  google_service_account: { name: 'Service Account', cat: 'identity', desc: 'A non-human identity used by workloads to call Google APIs.', icon: 'KeyRound' },
  google_secret_manager_secret: { name: 'Secret', cat: 'security', desc: 'A secret stored in Secret Manager.', icon: 'Lock' },
  google_artifact_registry_repository: { name: 'Artifact Registry', cat: 'container', desc: 'Stores container images and packages.', icon: 'Package' },
  // ---------------- Kubernetes / Helm
  kubernetes_namespace: { name: 'Namespace', cat: 'container', desc: 'A virtual cluster partition that groups Kubernetes objects.', icon: 'FolderOpen' },
  kubernetes_deployment: { name: 'Deployment', cat: 'container', desc: 'Runs and updates a set of identical pods.', icon: 'Boxes' },
  kubernetes_service: { name: 'K8s Service', cat: 'loadbalancer', desc: 'A stable network endpoint that load-balances across pods.', icon: 'Shuffle' },
  kubernetes_ingress_v1: { name: 'Ingress', cat: 'loadbalancer', desc: 'Routes external HTTP traffic to services.', icon: 'Waypoints' },
  kubernetes_config_map: { name: 'ConfigMap', cat: 'utility', desc: 'Non-secret configuration for pods.', icon: 'FileText' },
  kubernetes_secret: { name: 'K8s Secret', cat: 'security', desc: 'Secret configuration for pods.', icon: 'Lock' },
  helm_release: { name: 'Helm Release', cat: 'container', desc: 'Installs a Helm chart (a packaged Kubernetes app) into the cluster.', icon: 'Package' },
  // ---------------- Utility providers
  random_password: { name: 'Random Password', cat: 'utility', desc: 'Generates a random password once and stores it in state.', icon: 'KeyRound' },
  random_string: { name: 'Random String', cat: 'utility', desc: 'Generates a random string (often for unique names).', icon: 'Hash' },
  random_id: { name: 'Random ID', cat: 'utility', desc: 'Generates random bytes, often used as a unique suffix.', icon: 'Hash' },
  random_pet: { name: 'Random Pet Name', cat: 'utility', desc: 'Generates a random friendly name like "brave-otter".', icon: 'Hash' },
  null_resource: { name: 'Null Resource', cat: 'utility', desc: 'A placeholder used to run provisioners/scripts or force ordering.', icon: 'Cog' },
  terraform_data: { name: 'Terraform Data', cat: 'utility', desc: 'Built-in helper that stores values or triggers replacements.', icon: 'Cog' },
  time_sleep: { name: 'Sleep', cat: 'utility', desc: 'Waits a fixed duration, used to give APIs time to settle.', icon: 'Timer' },
  tls_private_key: { name: 'TLS Private Key', cat: 'security', desc: 'Generates a private key (e.g. for SSH).', icon: 'KeyRound' },
  local_file: { name: 'Local File', cat: 'utility', desc: 'Writes a file on the machine running OpenTofu/Terraform.', icon: 'FileText' },
}

const RULES: [RegExp, Category, string?][] = [
  [/(security_group|firewall|waf|network_acl|nsg|shield|guardduty)/, 'security', 'Shield'],
  [/(kms|secret|vault|certificate|acm|_key$|encryption|ssl)/, 'security', 'Lock'],
  [/(iam|role|policy|identity|permission|service_account|user|group_membership|access)/, 'identity', 'KeyRound'],
  [/(lambda|function|cloud_run|app_service|web_app|api_gateway|apigateway|step_function|sfn_)/, 'serverless', 'Zap'],
  [/(_lb|load_balancer|lb_|target_group|listener|ingress|application_gateway|front_door|backend_service|forwarding_rule)/, 'loadbalancer', 'Shuffle'],
  [/(vpc|vnet|virtual_network|subnet|route|gateway|nat|peering|network|eip|public_ip|address|endpoint|vpn|interface)/, 'network', 'Network'],
  [/(dns|route53|zone|record|cdn|cloudfront|domain)/, 'dns', 'Globe'],
  [/(ecs|eks|ecr|kubernetes|container|gke|aks|docker|helm|registry|fargate|node_pool|node_group)/, 'container', 'Container'],
  [/(instance|vm|virtual_machine|autoscal|launch|compute|server|ec2|scale_set|machine)/, 'compute', 'Server'],
  [/(s3|bucket|storage|blob|disk|volume|efs|ebs|file_system|backup|glacier)/, 'storage', 'HardDrive'],
  [/(rds|db_|_db|database|sql|dynamo|redis|cache|cosmos|mongo|aurora|spanner|bigtable|firestore|elasticsearch|opensearch)/, 'database', 'Database'],
  [/(sqs|sns|queue|topic|pubsub|kinesis|event|kafka|msk|servicebus|eventhub|mq)/, 'messaging', 'MessageSquare'],
  [/(cloudwatch|log|monitor|alarm|metric|alert|insights|trace|dashboard)/, 'monitoring', 'Activity'],
  [/(athena|glue|redshift|bigquery|dataflow|emr|analytics|warehouse|dataproc)/, 'analytics', 'ChartBar'],
  [/^(random_|null_|time_|local_|tls_|terraform_|archive_|external|http)/, 'utility', 'Cog'],
]

/** Types that only glue two other things together. Easy view turns them into edges. */
export const GLUE_PATTERN = /(_association|_attachment|_membership|_binding|_policy_attachment|^aws_route$|_rule_association)$/

/** Types that visually contain others in the architecture view, with nesting rank */
export const CONTAINER_RANK: Record<string, number> = {
  azurerm_resource_group: 1,
  aws_vpc: 2,
  azurerm_virtual_network: 2,
  google_compute_network: 2,
  digitalocean_vpc: 2,
  kubernetes_namespace: 2,
  kubernetes_namespace_v1: 2,
  aws_subnet: 3,
  azurerm_subnet: 3,
  google_compute_subnetwork: 3,
}

const PROVIDER_NAMES: Record<string, string> = {
  aws: 'AWS',
  azurerm: 'Azure',
  azuread: 'Azure AD',
  google: 'Google Cloud',
  'google-beta': 'Google Cloud',
  kubernetes: 'Kubernetes',
  helm: 'Helm',
  random: 'Random',
  null: 'Null',
  time: 'Time',
  tls: 'TLS',
  local: 'Local',
  cloudflare: 'Cloudflare',
  digitalocean: 'DigitalOcean',
  github: 'GitHub',
  datadog: 'Datadog',
  terraform: 'Built-in',
  archive: 'Archive',
  oci: 'Oracle Cloud',
  alicloud: 'Alibaba Cloud',
  vault: 'Vault',
}

export function providerOf(type: string): string {
  if (type === 'terraform_data') return 'terraform'
  return type.split('_')[0]
}

export function providerLabel(p: string): string {
  return (Object.hasOwn(PROVIDER_NAMES, p) ? PROVIDER_NAMES[p] : undefined) ?? p.charAt(0).toUpperCase() + p.slice(1)
}

function titleCase(s: string) {
  return s
    .split('_')
    .filter(Boolean)
    .map((w) => (w.length <= 3 && /^(vpc|vm|ip|lb|db|sql|dns|api|iam|kms|sns|sqs|ecs|eks|ecr|efs|ebs|rds|nat|acl|cdn|ssl|tls|nic)$/.test(w) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(' ')
}

export interface TypeInfo {
  friendly: string
  category: Category
  description: string
  icon: string
  provider: string
}

const cache = new Map<string, TypeInfo>()

export function typeInfo(type: string): TypeInfo {
  const hit = cache.get(type)
  if (hit) return hit
  const provider = providerOf(type)
  // hasOwn: types like "constructor" / "toString" must not hit Object.prototype
  const exact = Object.hasOwn(EXACT, type) ? EXACT[type] : undefined
  let info: TypeInfo
  if (exact) {
    info = { friendly: exact.name, category: exact.cat, description: exact.desc, icon: exact.icon ?? CATEGORIES[exact.cat].icon, provider }
  } else {
    const rest = type.slice(provider.length + 1) || type
    let cat: Category = 'other'
    let icon = CATEGORIES.other.icon
    for (const [re, c, ic] of RULES) {
      if (re.test(rest) || re.test(type)) {
        cat = c
        icon = ic ?? CATEGORIES[c].icon
        break
      }
    }
    info = {
      friendly: titleCase(rest),
      category: cat,
      description: `A ${providerLabel(provider)} "${titleCase(rest)}" resource (${CATEGORIES[cat].label.toLowerCase()}).`,
      icon,
      provider,
    }
  }
  cache.set(type, info)
  return info
}

// ---------------------------------------------------------------- Kubernetes manifests (by kind)

export interface K8sKindInfo {
  /** short label shown as the block's kind ("Deployment", "Volume claim") */
  label: string
  cat: Category
  icon: string
  desc: string
}

const K8S_KINDS: Record<string, K8sKindInfo> = {
  Namespace: { label: 'Namespace', cat: 'container', icon: 'FolderOpen', desc: 'A named partition of the cluster that groups objects. Names only have to be unique inside a namespace, and access rules, quotas and network policies can be scoped to it.' },
  Deployment: { label: 'Deployment', cat: 'container', icon: 'Boxes', desc: 'Keeps a set number of identical pods running from a pod template and replaces them gradually (rolling update) when the template changes. The usual choice for stateless apps.' },
  StatefulSet: { label: 'StatefulSet', cat: 'container', icon: 'Layers', desc: 'Runs pods with stable names (name-0, name-1 …) and a persistent volume of their own each, started one at a time in order. Used for databases and other apps that keep state.' },
  DaemonSet: { label: 'DaemonSet', cat: 'container', icon: 'Server', desc: 'Runs one copy of a pod on every node (or every matching node). Used for node agents such as log shippers, monitoring and networking.' },
  ReplicaSet: { label: 'ReplicaSet', cat: 'container', icon: 'Copy', desc: 'Keeps a fixed number of identical pods running. Usually created and managed by a Deployment rather than written by hand.' },
  ReplicationController: { label: 'ReplicationController', cat: 'container', icon: 'Copy', desc: 'The older predecessor of ReplicaSet: keeps a fixed number of identical pods running. Prefer a Deployment.' },
  Job: { label: 'Job', cat: 'container', icon: 'Play', desc: 'Runs pods until a task completes successfully (a migration, a batch import …), then stops.' },
  CronJob: { label: 'CronJob', cat: 'container', icon: 'CalendarClock', desc: 'Creates a Job on a schedule (cron syntax), e.g. nightly backups or reports.' },
  Pod: { label: 'Pod', cat: 'container', icon: 'Box', desc: 'The smallest unit Kubernetes runs: one or more containers sharing a network address and storage. A bare Pod is not recreated if its node fails, so apps normally use a Deployment.' },
  Service: { label: 'Service', cat: 'loadbalancer', icon: 'Shuffle', desc: 'A stable name and virtual IP in front of a changing set of pods. It load-balances across every ready pod whose labels match its selector; other pods reach it by DNS (name.namespace.svc).' },
  Ingress: { label: 'Ingress', cat: 'loadbalancer', icon: 'Route', desc: 'HTTP(S) routing from outside the cluster: maps host names and paths to Services. An ingress controller (NGINX, Traefik, a cloud load balancer …) does the actual work.' },
  IngressClass: { label: 'Ingress class', cat: 'loadbalancer', icon: 'Route', desc: 'Names an ingress controller so Ingresses can choose which one handles them.' },
  ConfigMap: { label: 'ConfigMap', cat: 'utility', icon: 'FileText', desc: 'Non-secret configuration (key/value pairs or whole files) that pods read as environment variables or mounted files.' },
  Secret: { label: 'Secret', cat: 'security', icon: 'Lock', desc: 'Sensitive data (passwords, tokens, TLS keys) that pods read as environment variables or mounted files. Values are only base64-encoded, not encrypted, unless the cluster encrypts secrets at rest. InfraLens never shows the values.' },
  PersistentVolumeClaim: { label: 'Volume claim', cat: 'storage', icon: 'HardDrive', desc: 'A request for persistent storage (size and access mode). The cluster binds it to a disk, usually created on demand through a StorageClass; pods mount it to keep data across restarts.' },
  PersistentVolume: { label: 'Persistent volume', cat: 'storage', icon: 'HardDrive', desc: 'A piece of storage in the cluster (a cloud disk, an NFS share …) that a volume claim can bind to.' },
  StorageClass: { label: 'Storage class', cat: 'storage', icon: 'Database', desc: 'Describes a kind of storage (disk type, replication, reclaim policy) so volume claims can get disks created on demand.' },
  ServiceAccount: { label: 'Service account', cat: 'identity', icon: 'UserRound', desc: 'An identity for pods. RBAC roles bound to it decide what the pods may do with the Kubernetes API; cloud providers can also map it to cloud IAM roles.' },
  Role: { label: 'Role', cat: 'identity', icon: 'ShieldCheck', desc: 'A list of permissions (verbs on resources) inside one namespace. It does nothing until a RoleBinding grants it to someone.' },
  ClusterRole: { label: 'Cluster role', cat: 'identity', icon: 'ShieldCheck', desc: 'A list of permissions that can apply cluster-wide or be reused in many namespaces. It does nothing until a binding grants it to someone.' },
  RoleBinding: { label: 'Role binding', cat: 'identity', icon: 'Link2', desc: 'Grants the permissions of a Role (or ClusterRole) to users, groups or service accounts, inside one namespace.' },
  ClusterRoleBinding: { label: 'Cluster role binding', cat: 'identity', icon: 'Link2', desc: 'Grants the permissions of a ClusterRole to users, groups or service accounts across the whole cluster.' },
  HorizontalPodAutoscaler: { label: 'Autoscaler', cat: 'compute', icon: 'Gauge', desc: 'Adds or removes replicas of a workload automatically based on load (CPU, memory or custom metrics), between a minimum and a maximum.' },
  NetworkPolicy: { label: 'Network policy', cat: 'security', icon: 'Shield', desc: 'Firewall rules for pods: once a pod is selected by a policy, only the traffic the policy allows can reach it (or leave it). Needs a network plugin that enforces policies.' },
  PodDisruptionBudget: { label: 'Disruption budget', cat: 'utility', icon: 'ShieldCheck', desc: 'Limits how many pods of an app can be down at once during voluntary disruptions such as node drains and upgrades.' },
  ResourceQuota: { label: 'Resource quota', cat: 'utility', icon: 'Gauge', desc: 'Caps the total CPU, memory, storage or object count a namespace may use.' },
  LimitRange: { label: 'Limit range', cat: 'utility', icon: 'Gauge', desc: 'Default and maximum CPU/memory requests and limits for containers in a namespace.' },
  CustomResourceDefinition: { label: 'CRD', cat: 'utility', icon: 'Puzzle', desc: 'Teaches the cluster a new object type (a custom resource). Usually installed with an operator or add-on, which then acts on objects of that type.' },
}

/** plain-English info for a Kubernetes kind; unknown kinds (custom resources) get a generic entry */
export function k8sKindInfo(kind: string, apiVersion = ''): K8sKindInfo {
  if (Object.hasOwn(K8S_KINDS, kind)) return K8S_KINDS[kind]
  return {
    label: kind,
    cat: 'other',
    icon: 'Braces',
    desc: `A "${kind}" object${apiVersion ? ` (${apiVersion})` : ''}. Not a built-in Kubernetes kind, so it is most likely a custom resource handled by an operator or add-on.`,
  }
}

// ---------------------------------------------------------------- AWS CloudFormation / SAM (by resource type)

/** CloudFormation types with a Terraform twin: reuse its catalog entry, glue flag and container rank */
const CFN_TO_TF: Record<string, string> = {
  'AWS::EC2::VPC': 'aws_vpc',
  'AWS::EC2::Subnet': 'aws_subnet',
  'AWS::EC2::InternetGateway': 'aws_internet_gateway',
  'AWS::EC2::NatGateway': 'aws_nat_gateway',
  'AWS::EC2::EIP': 'aws_eip',
  'AWS::EC2::RouteTable': 'aws_route_table',
  'AWS::EC2::Route': 'aws_route',
  'AWS::EC2::SubnetRouteTableAssociation': 'aws_route_table_association',
  'AWS::EC2::VPCEndpoint': 'aws_vpc_endpoint',
  'AWS::EC2::VPCPeeringConnection': 'aws_vpc_peering_connection',
  'AWS::EC2::NetworkAcl': 'aws_network_acl',
  'AWS::EC2::SecurityGroup': 'aws_security_group',
  'AWS::EC2::SecurityGroupIngress': 'aws_vpc_security_group_ingress_rule',
  'AWS::EC2::SecurityGroupEgress': 'aws_vpc_security_group_egress_rule',
  'AWS::EC2::Instance': 'aws_instance',
  'AWS::EC2::LaunchTemplate': 'aws_launch_template',
  'AWS::EC2::KeyPair': 'aws_key_pair',
  'AWS::EC2::Volume': 'aws_ebs_volume',
  'AWS::AutoScaling::AutoScalingGroup': 'aws_autoscaling_group',
  'AWS::Lambda::Function': 'aws_lambda_function',
  'AWS::Lambda::Permission': 'aws_lambda_permission',
  'AWS::ECS::Cluster': 'aws_ecs_cluster',
  'AWS::ECS::Service': 'aws_ecs_service',
  'AWS::ECS::TaskDefinition': 'aws_ecs_task_definition',
  'AWS::ECR::Repository': 'aws_ecr_repository',
  'AWS::EKS::Cluster': 'aws_eks_cluster',
  'AWS::EKS::Nodegroup': 'aws_eks_node_group',
  'AWS::ElasticLoadBalancingV2::LoadBalancer': 'aws_lb',
  'AWS::ElasticLoadBalancingV2::TargetGroup': 'aws_lb_target_group',
  'AWS::ElasticLoadBalancingV2::Listener': 'aws_lb_listener',
  'AWS::ElasticLoadBalancingV2::ListenerRule': 'aws_lb_listener_rule',
  'AWS::S3::Bucket': 'aws_s3_bucket',
  'AWS::S3::BucketPolicy': 'aws_s3_bucket_policy',
  'AWS::EFS::FileSystem': 'aws_efs_file_system',
  'AWS::RDS::DBInstance': 'aws_db_instance',
  'AWS::RDS::DBSubnetGroup': 'aws_db_subnet_group',
  'AWS::RDS::DBCluster': 'aws_rds_cluster',
  'AWS::DynamoDB::Table': 'aws_dynamodb_table',
  'AWS::ElastiCache::CacheCluster': 'aws_elasticache_cluster',
  'AWS::IAM::Role': 'aws_iam_role',
  'AWS::IAM::ManagedPolicy': 'aws_iam_policy',
  'AWS::IAM::InstanceProfile': 'aws_iam_instance_profile',
  'AWS::IAM::User': 'aws_iam_user',
  'AWS::KMS::Key': 'aws_kms_key',
  'AWS::SecretsManager::Secret': 'aws_secretsmanager_secret',
  'AWS::CertificateManager::Certificate': 'aws_acm_certificate',
  'AWS::SQS::Queue': 'aws_sqs_queue',
  'AWS::SNS::Topic': 'aws_sns_topic',
  'AWS::SNS::Subscription': 'aws_sns_topic_subscription',
  'AWS::Logs::LogGroup': 'aws_cloudwatch_log_group',
  'AWS::CloudWatch::Alarm': 'aws_cloudwatch_metric_alarm',
  'AWS::Events::Rule': 'aws_cloudwatch_event_rule',
  'AWS::Route53::HostedZone': 'aws_route53_zone',
  'AWS::Route53::RecordSet': 'aws_route53_record',
  'AWS::CloudFront::Distribution': 'aws_cloudfront_distribution',
  'AWS::ApiGateway::RestApi': 'aws_api_gateway_rest_api',
  'AWS::ApiGatewayV2::Api': 'aws_apigatewayv2_api',
}

/** CloudFormation-only types (and SAM); `glue` = only connects two other resources */
const CFN_EXACT: Record<string, Entry & { glue?: boolean }> = {
  'AWS::EC2::VPCGatewayAttachment': { name: 'Gateway Attachment', cat: 'network', desc: 'Attaches an internet (or VPN) gateway to the VPC. Until it exists, routes through the gateway do not work.', icon: 'Link2', glue: true },
  'AWS::EC2::SubnetNetworkAclAssociation': { name: 'Network ACL Association', cat: 'security', desc: 'Applies a network ACL to a subnet.', icon: 'Link2', glue: true },
  'AWS::EC2::GatewayRouteTableAssociation': { name: 'Gateway Route Table Association', cat: 'network', desc: 'Connects a gateway to a route table (edge routing).', icon: 'Link2', glue: true },
  'AWS::IAM::Policy': { name: 'IAM Policy', cat: 'identity', desc: 'A policy document attached directly to roles, users or groups, granting the actions it lists.', icon: 'FileText' },
  'AWS::IAM::UserToGroupAddition': { name: 'Group Membership', cat: 'identity', desc: 'Adds IAM users to a group.', icon: 'Link2', glue: true },
  'AWS::SQS::QueuePolicy': { name: 'Queue Policy', cat: 'identity', desc: 'Says who may send to or read from the queue (e.g. an SNS topic or another account).', icon: 'KeyRound' },
  'AWS::SNS::TopicPolicy': { name: 'Topic Policy', cat: 'identity', desc: 'Says who may publish to or subscribe to the topic.', icon: 'KeyRound' },
  'AWS::Lambda::EventSourceMapping': { name: 'Event Source Mapping', cat: 'serverless', desc: 'Polls a queue or stream (SQS, Kinesis, DynamoDB Streams …) and invokes a Lambda function with batches of records.', icon: 'Plug' },
  'AWS::Lambda::LayerVersion': { name: 'Lambda Layer', cat: 'serverless', desc: 'Shared code or libraries that Lambda functions can include.', icon: 'Layers' },
  'AWS::Lambda::Url': { name: 'Function URL', cat: 'serverless', desc: 'A dedicated HTTPS endpoint that invokes a Lambda function directly.', icon: 'Globe' },
  'AWS::ApiGateway::Resource': { name: 'API Path', cat: 'serverless', desc: 'A path segment (e.g. /orders) in a REST API.', icon: 'Route' },
  'AWS::ApiGateway::Method': { name: 'API Method', cat: 'serverless', desc: 'An HTTP method on an API path and the backend (integration) it calls.', icon: 'Route' },
  'AWS::ApiGateway::Deployment': { name: 'API Deployment', cat: 'serverless', desc: 'A snapshot of the REST API that a stage serves.', icon: 'Package' },
  'AWS::ApiGateway::Stage': { name: 'API Stage', cat: 'serverless', desc: 'A named, callable version of the API (e.g. prod) with its own URL and settings.', icon: 'Globe' },
  'AWS::ApiGatewayV2::Stage': { name: 'API Stage', cat: 'serverless', desc: 'A named, callable version of the HTTP API with its own URL.', icon: 'Globe' },
  'AWS::ApiGatewayV2::Route': { name: 'API Route', cat: 'serverless', desc: 'Maps a method and path (e.g. GET /orders) to an integration.', icon: 'Route' },
  'AWS::ApiGatewayV2::Integration': { name: 'API Integration', cat: 'serverless', desc: 'The backend an HTTP API route calls (a Lambda function, an HTTP URL …).', icon: 'Plug' },
  'AWS::StepFunctions::StateMachine': { name: 'Step Functions', cat: 'serverless', desc: 'A workflow that runs steps (Lambda calls, waits, branches, retries) in order and keeps track of each run.', icon: 'Waypoints' },
  'AWS::Events::EventBus': { name: 'Event Bus', cat: 'messaging', desc: 'An EventBridge bus that receives events and routes them to targets through rules.', icon: 'MessageSquare' },
  'AWS::Scheduler::Schedule': { name: 'Schedule', cat: 'messaging', desc: 'Runs a target (Lambda, Step Functions …) on a schedule.', icon: 'Timer' },
  'AWS::Kinesis::Stream': { name: 'Kinesis Stream', cat: 'messaging', desc: 'A real-time data stream that many consumers can read in order.', icon: 'MessageSquare' },
  'AWS::ElastiCache::ReplicationGroup': { name: 'ElastiCache Cluster', cat: 'database', desc: 'Managed Redis/Valkey with replicas and automatic failover.', icon: 'Database' },
  'AWS::ElastiCache::SubnetGroup': { name: 'Cache Subnet Group', cat: 'database', desc: 'Tells ElastiCache which subnets the cache nodes may use.', icon: 'LayoutGrid' },
  'AWS::EFS::MountTarget': { name: 'EFS Mount Target', cat: 'storage', desc: 'A network endpoint in a subnet through which instances mount the file system.', icon: 'Plug' },
  'AWS::ECS::CapacityProvider': { name: 'ECS Capacity Provider', cat: 'container', desc: 'Tells ECS where tasks get compute from (an Auto Scaling group or Fargate).', icon: 'Server' },
  'AWS::ApplicationAutoScaling::ScalableTarget': { name: 'Scalable Target', cat: 'compute', desc: 'Registers something (an ECS service, a DynamoDB table …) for automatic scaling between a minimum and a maximum.', icon: 'Gauge' },
  'AWS::ApplicationAutoScaling::ScalingPolicy': { name: 'Scaling Policy', cat: 'compute', desc: 'Scales a target in or out based on a metric (e.g. keep CPU at 60%).', icon: 'Gauge' },
  'AWS::AutoScaling::ScalingPolicy': { name: 'Scaling Policy', cat: 'compute', desc: 'Adds or removes instances from an Auto Scaling group based on a metric.', icon: 'Gauge' },
  'AWS::WAFv2::WebACL': { name: 'Web ACL (WAF)', cat: 'security', desc: 'Web application firewall rules that filter HTTP requests before they reach a load balancer, API or CDN.', icon: 'Shield' },
  'AWS::WAFv2::WebACLAssociation': { name: 'WAF Association', cat: 'security', desc: 'Applies a WAF web ACL to a load balancer or API.', icon: 'Link2', glue: true },
  'AWS::Cognito::UserPool': { name: 'Cognito User Pool', cat: 'identity', desc: 'A user directory: sign-up, sign-in and tokens for the users of your app.', icon: 'UserRound' },
  'AWS::Cognito::UserPoolClient': { name: 'User Pool Client', cat: 'identity', desc: 'An app allowed to sign users in against a Cognito user pool.', icon: 'KeyRound' },
  'AWS::SSM::Parameter': { name: 'SSM Parameter', cat: 'utility', desc: 'A value in Systems Manager Parameter Store that apps and other stacks can read.', icon: 'FileText' },
  'AWS::KMS::Alias': { name: 'KMS Alias', cat: 'security', desc: 'A friendly name (alias/…) for a KMS key.', icon: 'Hash' },
  'AWS::CloudFront::OriginAccessControl': { name: 'Origin Access Control', cat: 'security', desc: 'Lets CloudFront read from a private S3 bucket so the bucket itself can stay closed.', icon: 'Lock' },
  'AWS::CloudFormation::Stack': { name: 'Nested Stack', cat: 'other', desc: 'Deploys another CloudFormation template as a child stack. Its outputs can be read with Fn::GetAtt Stack.Outputs.Name.', icon: 'Package' },
  'AWS::CloudFormation::WaitConditionHandle': { name: 'Wait Condition Handle', cat: 'utility', desc: 'A pre-signed URL an instance calls to signal that it finished setting up.', icon: 'Timer' },
  'AWS::CloudFormation::WaitCondition': { name: 'Wait Condition', cat: 'utility', desc: 'Pauses the deploy until a signal arrives (or a timeout), e.g. from a booting instance.', icon: 'Timer' },
  'AWS::CloudFormation::CustomResource': { name: 'Custom Resource', cat: 'utility', desc: 'Runs your own code (usually a Lambda function named by ServiceToken) when the stack is created, updated or deleted.', icon: 'Puzzle' },
  // hidden in the Easy view like glue: it creates nothing anyone uses
  'AWS::CDK::Metadata': { name: 'CDK Metadata', cat: 'utility', desc: 'Version information the AWS CDK adds to synthesized templates. It creates nothing you use.', icon: 'FileText', glue: true },
  // ---- SAM (Transform: AWS::Serverless-2016-10-31)
  'AWS::Serverless::Function': { name: 'Serverless Function', cat: 'serverless', desc: 'A SAM function: SAM turns it into a Lambda function, an IAM execution role (unless Role is set) and the triggers listed under Events (API routes, queues, schedules …).', icon: 'Zap' },
  'AWS::Serverless::Api': { name: 'Serverless REST API', cat: 'serverless', desc: 'A SAM REST API: becomes an API Gateway REST API, a deployment and a stage. Functions add routes to it through their Api events.', icon: 'Plug' },
  'AWS::Serverless::HttpApi': { name: 'Serverless HTTP API', cat: 'serverless', desc: 'A SAM HTTP API (API Gateway v2): cheaper and simpler than a REST API. Functions add routes through their HttpApi events.', icon: 'Plug' },
  'AWS::Serverless::SimpleTable': { name: 'Simple Table', cat: 'database', desc: 'A SAM shortcut for a DynamoDB table with a single primary key.', icon: 'Database' },
  'AWS::Serverless::StateMachine': { name: 'Serverless State Machine', cat: 'serverless', desc: 'A SAM Step Functions workflow, with its role and triggers.', icon: 'Waypoints' },
  'AWS::Serverless::LayerVersion': { name: 'Lambda Layer', cat: 'serverless', desc: 'Shared code or libraries that Lambda functions can include.', icon: 'Layers' },
  'AWS::Serverless::Application': { name: 'Serverless Application', cat: 'other', desc: 'Deploys a nested application (from the Serverless Application Repository or a local template) as a child stack.', icon: 'Package' },
  'AWS::Serverless::Connector': { name: 'SAM Connector', cat: 'identity', desc: 'Grants one resource permission to use another (e.g. a function writing to a table); SAM writes the IAM policy.', icon: 'Link2', glue: true },
}

export interface CfnTypeInfo extends TypeInfo {
  /** only connects two other resources: drawn as an edge in the Easy view */
  glue: boolean
  /** container nesting rank (VPC 2 > subnet 3) */
  rank?: number
}

const cfnCache = new Map<string, CfnTypeInfo>()
const spaced = (s: string) => s.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
const snake = (s: string) => spaced(s).replace(/ /g, '_').toLowerCase()

/** friendly info for a CloudFormation resource type (`AWS::EC2::VPC`, `AWS::Serverless::Function`, `Custom::Seeder`) */
export function cfnTypeInfo(type: string): CfnTypeInfo {
  const hit = cfnCache.get(type)
  if (hit) return hit
  let info: CfnTypeInfo
  const tf = Object.hasOwn(CFN_TO_TF, type) ? CFN_TO_TF[type] : undefined
  const exact = Object.hasOwn(CFN_EXACT, type) ? CFN_EXACT[type] : undefined
  if (exact) {
    info = { friendly: exact.name, category: exact.cat, description: exact.desc, icon: exact.icon ?? CATEGORIES[exact.cat].icon, provider: 'aws', glue: !!exact.glue }
  } else if (tf) {
    info = { ...typeInfo(tf), provider: 'aws', glue: GLUE_PATTERN.test(tf), rank: Object.hasOwn(CONTAINER_RANK, tf) ? CONTAINER_RANK[tf] : undefined }
  } else if (/^Custom::./.test(type)) {
    const name = spaced(type.slice('Custom::'.length))
    info = {
      friendly: `Custom: ${name}`,
      category: 'utility',
      description: `A custom resource ("${name}"): your own code, usually a Lambda function named by ServiceToken, runs when the stack is created, updated or deleted.`,
      icon: 'Puzzle',
      provider: 'aws',
      glue: false,
    }
  } else {
    // AWS::Service::Resource → the Terraform rules on aws_service_resource pick a category
    const [vendor = '', service = '', resource = ''] = type.split('::')
    const generic = typeInfo(`aws_${snake(service)}_${snake(resource)}`)
    const alexa = vendor === 'Alexa'
    info = {
      friendly: resource ? `${service} ${spaced(resource)}` : type,
      category: generic.category,
      description: `An ${alexa ? 'Alexa' : 'AWS'} "${type}" resource (${CATEGORIES[generic.category].label.toLowerCase()}).`,
      icon: generic.icon,
      provider: alexa ? 'alexa' : 'aws',
      glue: /(Association|Attachment)$/.test(resource),
    }
  }
  cfnCache.set(type, info)
  return info
}

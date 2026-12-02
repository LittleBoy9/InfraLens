import type { SourceFile } from '../core/model/build'

export const gcpSample: SourceFile[] = [
  {
    path: 'main.tf',
    content: `terraform {
  backend "gcs" {
    bucket = "acme-tofu-state"
    prefix = "events-api"
  }
}

provider "google" {
  project = var.project_id
  region  = var.region
}

variable "project_id" {
  type        = string
  description = "GCP project that hosts the events API"
}

variable "region" {
  type    = string
  default = "europe-west1"
}

resource "google_project_service" "apis" {
  for_each = toset(["run.googleapis.com", "pubsub.googleapis.com", "sqladmin.googleapis.com"])
  service  = each.value
}

# Local module: shows how modules are expanded into a box
module "storage" {
  source     = "./modules/bucket"
  name       = "\${var.project_id}-events-archive"
  location   = var.region
  versioning = true
}

# Registry module: not uploaded, so drawn as a single block
module "network" {
  source       = "terraform-google-modules/network/google"
  version      = "~> 9.0"
  project_id   = var.project_id
  network_name = "events-vpc"
  subnets = [{
    subnet_name   = "events"
    subnet_ip     = "10.10.0.0/24"
    subnet_region = var.region
  }]
}

resource "google_service_account" "api" {
  account_id   = "events-api"
  display_name = "Events API runtime"
}

resource "google_pubsub_topic" "events" {
  name       = "events"
  depends_on = [google_project_service.apis]
}

resource "google_pubsub_subscription" "archiver" {
  name  = "events-archiver"
  topic = google_pubsub_topic.events.id
  cloud_storage_config {
    bucket = module.storage.bucket_name
  }
}

resource "google_sql_database_instance" "db" {
  name             = "events-db"
  database_version = "POSTGRES_16"
  region           = var.region
  settings {
    tier = "db-custom-2-7680"
    ip_configuration {
      ipv4_enabled    = false
      private_network = module.network.network_self_link
    }
  }
  depends_on = [google_project_service.apis]
}

resource "google_sql_database" "events" {
  name     = "events"
  instance = google_sql_database_instance.db.name
}

resource "google_cloud_run_v2_service" "api" {
  name     = "events-api"
  location = var.region
  template {
    service_account = google_service_account.api.email
    containers {
      image = "europe-docker.pkg.dev/\${var.project_id}/apps/events-api:latest"
      env {
        name  = "TOPIC"
        value = google_pubsub_topic.events.name
      }
      env {
        name  = "DB_CONN"
        value = google_sql_database_instance.db.connection_name
      }
    }
  }
}

output "api_url" {
  value = google_cloud_run_v2_service.api.uri
}
`,
  },
  {
    path: 'modules/bucket/main.tf',
    content: `variable "name" {
  type = string
}

variable "location" {
  type = string
}

variable "versioning" {
  type    = bool
  default = false
}

resource "google_kms_key_ring" "this" {
  name     = "\${var.name}-ring"
  location = var.location
}

resource "google_kms_crypto_key" "this" {
  name     = "\${var.name}-key"
  key_ring = google_kms_key_ring.this.id
}

resource "google_storage_bucket" "this" {
  name                        = var.name
  location                    = var.location
  uniform_bucket_level_access = true
  versioning {
    enabled = var.versioning
  }
  encryption {
    default_kms_key_name = google_kms_crypto_key.this.id
  }
  lifecycle_rule {
    condition {
      age = 90
    }
    action {
      type          = "SetStorageClass"
      storage_class = "COLDLINE"
    }
  }
}

output "bucket_name" {
  value = google_storage_bucket.this.name
}
`,
  },
]

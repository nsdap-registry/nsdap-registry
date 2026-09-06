import type { CloudConfig } from '@stacksjs/types'
import type { CloudConfig as TsCloudConfig } from '@stacksjs/ts-cloud'
import { servers } from '~/cloud/servers'
import { env } from '@stacksjs/env'

/**
 * Stacks Cloud Configuration
 *
 * This file defines your cloud infrastructure configuration for Stacks.
 * Supports both server mode (Forge-style) and serverless mode (Vapor-style).
 *
 * Environment variables:
 * - CLOUD_ENV: Set the active environment (production, staging, development)
 * - NODE_ENV: Fallback for CLOUD_ENV
 *
 * @see https://github.com/stacksjs/ts-cloud
 */

// ts-cloud configuration for deployment
/**
 * Shared paths on the box.
 *
 * The database lives outside the release directory so it survives a deploy;
 * a release-local file would be replaced on every push and the registry would
 * come back empty each time.
 */
const SHARED_ROOT = '/var/www/nsdap-registry-shared'
const SHARED_DATABASE = `${SHARED_ROOT}/database/stacks.sqlite`
const PORT_MAIN = 3120
const PORT_API = 3121

/**
 * Link `.env.keys` in from the site's persistent `shared/` dir.
 *
 * `.env.production` ships with its sensitive values encrypted; the private
 * half that decrypts them is gitignored, and ts-cloud builds the release from
 * git-tracked files, so it can never ride along. Non-fatal, because a first
 * deploy runs before the file exists.
 */
const LINK_ENV_KEYS = 'ln -sf ../../shared/.env.keys .env.keys 2>/dev/null || true'

/**
 * Install with a Bun that can read this lockfile.
 *
 * bun.lock here is lockfileVersion 2, which the box's stable 1.3.14 rejects;
 * it would discard the lockfile and resolve fresh against a monorepo that
 * publishes ~100 packages in a rolling window, so a deploy would fail on
 * whichever sibling had not landed yet. A project-local canary Bun is kept
 * outside every release and reused. The system bun is left alone: other
 * tenants share it and upgrading it is the box owner's call, not a side
 * effect of this deploy.
 */
const INSTALL_BUN = `${SHARED_ROOT}/bin/bun`

const ENSURE_INSTALL_BUN = `test -x ${INSTALL_BUN} || (mkdir -p ${SHARED_ROOT}/bin && cd /tmp `
  + '&& curl -fsSL -o bun-canary.zip https://github.com/oven-sh/bun/releases/download/canary/bun-linux-x64.zip '
  + `&& unzip -oq bun-canary.zip && mv bun-linux-x64/bun ${INSTALL_BUN} && chmod +x ${INSTALL_BUN} `
  + '&& rm -rf bun-canary.zip bun-linux-x64)'

const INSTALL_DEPS = `${INSTALL_BUN} install --frozen-lockfile`

/**
 * The OCR toolchain, installed on the box rather than by hand.
 *
 * Extraction needs a PDF renderer and Tesseract's German models, and neither
 * arrives with the release: Pantry supplies the binaries from deps.yaml, and
 * the language models ship separately from the Tesseract project. Doing this
 * in preStart means a fresh box is ready without anyone remembering a runbook
 * step, and it is idempotent so every later deploy is a no-op.
 *
 * Kept non-fatal. A deploy that cannot reach GitHub should still put the site
 * up; `buddy nsdap:extract` checks for both and refuses with a clear message,
 * so a missing model surfaces there rather than as a failed release.
 */
/**
 * The OCR toolchain, from Ubuntu rather than Pantry.
 *
 * Pantry can fetch the binaries but not their shared libraries on this box:
 * 20 of its packages fail to download, and the `pdfinfo` it installs then dies
 * on a missing `libLerc.so.4`. Present but unrunnable is the worst outcome —
 * it looks installed.
 *
 * Ubuntu 24.04 ships all of it, libraries included, and `tesseract-ocr-frk`
 * carries the Fraktur model that reads the printed field labels. Note the
 * name: Debian calls it `frk` where tessdata_best calls it `deu_latf`, which
 * is why the extractor accepts either.
 *
 * Idempotent, and non-fatal: a site that cannot OCR should still serve, and
 * `buddy nsdap:extract` refuses with a clear message when the tools are
 * absent, so the failure surfaces where it matters instead of failing a
 * deploy.
 */
const INSTALL_OCR_TOOLS = 'command -v pdftoppm >/dev/null 2>&1 && command -v tesseract >/dev/null 2>&1 '
  + '|| DEBIAN_FRONTEND=noninteractive apt-get install -y -qq poppler-utils tesseract-ocr tesseract-ocr-deu tesseract-ocr-frk '
  + '|| echo "[deploy] OCR toolchain install failed; nsdap:extract will report what is missing"'

// Language models come from apt above (tesseract-ocr-deu, tesseract-ocr-frk),
// so there is nothing to fetch from GitHub at deploy time.

export const tsCloud: TsCloudConfig = {
  project: {
    name: 'nsdap-registry',
    slug: 'nsdap-registry',
    region: 'us-east-1',
  },

  /**
   * Compute lives on Hetzner, not AWS.
   *
   * `attachTo` means this project provisions nothing of its own: it deploys
   * onto the `stacks-<environment>-app` server the `stacks` project owns,
   * shipping only this site's rpx fragment and DNS. The box lifecycle,
   * firewall and other tenants stay untouched. Reading the shared server needs
   * HCLOUD_TOKEN in the environment.
   */
  cloud: {
    provider: 'hetzner',
    attachTo: 'stacks',
  },

  mode: 'server',

  sites: {
    /**
     * The registry renders stx views and serves its API from one Bun process,
     * so it runs under `buddy serve` behind rpx rather than shipping as a
     * static bundle.
     *
     * 3120 is this project's slot on the shared box, localhost only, with rpx
     * fronting it by Host. Everything up to 3118 is claimed by the box owner
     * and the other tenants.
     *
     * `start` must name a module bun can execute: ts-cloud always builds
     * `ExecStart=/usr/local/bin/bun <start>`, so pointing it at the root
     * `buddy` shell script would make bun parse shell as JavaScript.
     */
    main: {
      root: '.',
      path: '/',
      domain: 'nsdap.stacksjs.com',
      start: 'bun storage/framework/runtime/production/serve.js',
      port: PORT_MAIN,
      /*
       * State the app writes and must keep across releases.
       *
       * A release is a fresh tarball, so anything not listed here starts empty
       * every deploy. That is exactly what happened: the catalog of 5,443
       * rolls, the harvest records and the queued crops all lived in a release
       * directory, and each deploy replaced them with an empty database and an
       * empty crops folder while the site kept serving. It had to be repaired
       * by hand after three separate deploys before this was declared.
       *
       * - public/htr/crops        the field images /transcribe and /review
       *   display; re-rendering them means re-downloading 400MB rolls
       * - storage/htr             the HTR venv and models, which are multiple
       *   GB of machine-specific binaries and must never ship in a tarball
       */
      sharedPaths: [
        // The database is deliberately NOT listed here. DB_DATABASE_PATH below
        // already points at SHARED_ROOT, which is outside the release tree and
        // survives a deploy on its own. Listing it as well symlinked the
        // release copy to a *second* shared file, and the two diverged within
        // a day — the app kept writing to SHARED_ROOT while the symlinked copy
        // sat one table behind, close enough to look right in a spot check.
        'public/htr/crops',
        'storage/htr',
      ],
      preStart: [
        LINK_ENV_KEYS,
        ENSURE_INSTALL_BUN,
        INSTALL_DEPS,
        INSTALL_OCR_TOOLS,
        'mkdir -p storage/framework/runtime/production',
        'bun build --production --target=bun --packages=external app/ProductionServer.ts --outfile storage/framework/runtime/production/serve.js',
        // The database lives outside the release, so its directory has to
        // exist before migrate runs; on a fresh box nothing else creates it.
        `mkdir -p ${SHARED_ROOT}/database`,
        'bun node_modules/@stacksjs/buddy/dist/cli.js migrate --force',
      ],
      env: {
        APP_ENV: 'production',
        NODE_ENV: 'production',
        PORT_API: String(PORT_API),
        API_URL: `http://127.0.0.1:${PORT_API}`,
        DB_DATABASE_PATH: SHARED_DATABASE,
        // Typesense is not provisioned on the shared box, so search falls back
        // to the database. Setting this explicitly stops the app probing a
        // port that on a shared box could answer from another tenant.
        SEARCH_ENGINE_DRIVER: 'database',
      },
    },

    /**
     * Loopback-only route process. The public page server forwards POSTs here,
     * keeping transcription values out of query strings and request logs. No
     * domain means rpx never exposes this port directly.
     */
    api: {
      root: '.',
      start: 'bun node_modules/@stacksjs/actions/dist/serve/api.js',
      port: PORT_API,
      preStart: [
        LINK_ENV_KEYS,
        INSTALL_DEPS,
      ],
      env: {
        HOST: '127.0.0.1',
        APP_ENV: 'production',
        NODE_ENV: 'production',
        DB_DATABASE_PATH: SHARED_DATABASE,
        SEARCH_ENGINE_DRIVER: 'database',
      },
    },
  },

  environments: {
    production: {
      type: 'production',
      region: 'us-east-1',
      variables: {
        NODE_ENV: 'production',
        LOG_LEVEL: 'info',
      },
    },
    staging: {
      type: 'staging',
      region: 'us-east-1',
      variables: {
        NODE_ENV: 'staging',
        LOG_LEVEL: 'debug',
      },
    },
    development: {
      type: 'development',
      region: 'us-east-1',
      variables: {
        NODE_ENV: 'development',
        LOG_LEVEL: 'debug',
      },
    },
  },

  /**
   * Infrastructure configuration
   * Define your cloud resources here
   */
  infrastructure: {
    /**
     * Compute Configuration
     *
     * For mode: 'server'
     * Defines the EC2 instances running your Stacks/Bun application.
     * When instances > 1, load balancer is automatically enabled.
     *
     * For mode: 'serverless'
     * These settings are not used. See 'containers' configuration instead.
     *
     * @example Single instance (development/staging)
     * compute: { instances: 1, size: 'micro' }
     *
     * @example Multiple instances with auto-scaling (production)
     * compute: {
     *   instances: 3,
     *   size: 'small',
     *   autoScaling: { min: 2, max: 10, scaleUpThreshold: 70 },
     * }
     *
     * @example Mixed instance fleet for cost optimization
     * compute: {
     *   instances: 3,
     *   fleet: [
     *     { size: 'small', weight: 1 },
     *     { size: 'medium', weight: 2 },
     *     { size: 'small', weight: 1, spot: true },
     *   ],
     *   spotConfig: {
     *     baseCapacity: 1,           // Always keep 1 on-demand
     *     onDemandPercentage: 50,    // 50% on-demand, 50% spot
     *     strategy: 'capacity-optimized',
     *   },
     * }
     */
    compute: {
      instances: 1,
      size: 'small', // Provider-agnostic: 'nano', 'micro', 'small', 'medium', 'large', 'xlarge', '2xlarge' (small = 2GB RAM, needed for bun install)
      disk: {
        size: 20,
        type: 'ssd', // Provider-agnostic: 'standard', 'ssd', 'premium'
        encrypted: true,
      },
      // Uncomment for auto-scaling:
      // autoScaling: {
      //   min: 1,
      //   max: 5,
      //   scaleUpThreshold: 70,
      //   scaleDownThreshold: 30,
      // },
      // Uncomment for mixed instance fleet:
      // fleet: [
      //   { size: 'micro', weight: 1 },
      //   { size: 'small', weight: 2 },
      //   { size: 'micro', weight: 1, spot: true },
      // ],
      // spotConfig: {
      //   baseCapacity: 1,
      //   onDemandPercentage: 50,
      //   strategy: 'capacity-optimized',
      // },
    },

    /**
     * Server Definitions
     * EC2 instances for server mode deployment
     */
    servers: {
      app: servers.app,
      // app2: servers.app2,
      // web: servers.web,
      // cache: servers.cache,
    } as NonNullable<TsCloudConfig['infrastructure']>['servers'],

    /**
     * Jump Box / Bastion Host
     *
     * Provides SSH access to your private cloud resources.
     * Set to `true` for a default t3.micro jump box, or configure options.
     *
     * Connect via: buddy cloud:ssh
     * Or via SSM: aws ssm start-session --target <instance-id>
     */
    // jumpBox: true,
    // jumpBox: {
    //   enabled: true,
    //   size: 'micro',
    //   keyName: 'stacks-production',
    //   allowedCidrs: ['0.0.0.0/0'],
    //   databaseTools: true,
    //   mountEfs: true,
    // },

    /**
     * Container Configuration (for serverless mode only)
     *
     * Defines ECS Fargate containers running your Bun API.
     * Only used when mode: 'serverless'.
     *
     * @example Basic API container
     * containers: {
     *   api: {
     *     cpu: 256,    // 0.25 vCPU
     *     memory: 512, // 512 MB
     *     port: 3000,
     *     healthCheck: '/health',
     *   }
     * }
     *
     * @example Production API with auto-scaling
     * containers: {
     *   api: {
     *     cpu: 512,
     *     memory: 1024,
     *     port: 3000,
     *     desiredCount: 2,
     *     autoScaling: {
     *       min: 2,
     *       max: 10,
     *       targetCpuUtilization: 70,
     *     },
     *   }
     * }
     */
    containers: {
      api: {
        cpu: 512, // 256, 512, 1024, 2048, 4096
        memory: 1024, // Must be compatible with CPU (512 MB - 16 GB)
        port: 3000,
        healthCheck: '/health',
        desiredCount: 2,
        autoScaling: {
          min: 1,
          max: 10,
          targetCpuUtilization: 70,
          targetMemoryUtilization: 80,
        },
      },
    },

    /**
     * Load Balancer Configuration
     *
     * Controls whether to use an Application Load Balancer (ALB) for traffic distribution.
     * Automatically enabled when compute.instances > 1.
     *
     * Benefits of ALB:
     * - SSL termination with ACM certificates (free)
     * - Health checks and automatic failover
     * - HTTP to HTTPS redirect
     * - Multiple target support
     *
     * When to disable:
     * - Cost optimization (ALB costs ~$16/month minimum)
     * - Simple single-instance deployments
     * - Using Let's Encrypt for SSL instead of ACM
     */
    loadBalancer: {
      enabled: true,
      type: 'application',
      healthCheck: {
        path: '/health',
        interval: 30,
        healthyThreshold: 2,
        unhealthyThreshold: 5,
      },
    },

    /**
     * SSL/TLS Configuration
     *
     * Supports two providers:
     * - 'acm': AWS Certificate Manager (free, requires ALB or CloudFront)
     * - 'letsencrypt': Free certificates (works without ALB, runs on EC2)
     *
     * When loadBalancer.enabled = true:
     *   - Uses ACM by default (recommended)
     *   - Certificates are automatically requested and validated via DNS
     *   - HTTP to HTTPS redirect handled by ALB
     *
     * When loadBalancer.enabled = false:
     *   - Uses Let's Encrypt by default
     *   - Certificates are obtained and renewed automatically on EC2
     *   - Requires port 80 for HTTP-01 challenge or DNS for DNS-01
     */
    ssl: {
      enabled: true,
      provider: 'acm', // 'acm' | 'letsencrypt'
      domains: env.SSL_DOMAINS?.split(',') || ['stacksjs.com', 'www.stacksjs.com'],
      redirectHttp: true,
      // Let's Encrypt configuration (used when provider: 'letsencrypt' or loadBalancer.enabled: false)
      letsEncrypt: {
        email: env.LETSENCRYPT_EMAIL || 'admin@stacksjs.com',
        staging: false, // Set to true for testing
        autoRenew: true,
      },
    },

    /**
     * DNS Configuration
     */
    dns: {
      domain: env.APP_DOMAIN || 'stacksjs.com',
      hostedZoneId: env.AWS_HOSTED_ZONE_ID || 'Z01455702Q7952O6RCY37', // Route53 hosted zone ID
    },

    /**
     * Storage Configuration
     * S3 buckets for frontend, assets, uploads, etc.
     *
     * Mirrors the old CDK StorageStack defaults:
     * - public: website-hosting bucket for frontend (index.html)
     * - private: locked-down bucket for uploads, secrets, etc.
     * - docs: website-hosting bucket for documentation (conditional)
     * - logs: access-log bucket (retained on delete for audit)
     */
    storage: {
      'public': {
        public: true,
        encryption: true,
        versioning: true,
        website: {
          indexDocument: 'index.html',
          errorDocument: 'index.html',
        },
      },
      'private': {
        encryption: true,
        versioning: true,
      },
      'docs': {
        public: true,
        encryption: true,
        versioning: true,
        path: '/docs',
        pathRewriteStyle: 'flat',
        website: {
          indexDocument: 'index.html',
          errorDocument: '404.html',
        },
      },
      'blog': {
        public: true,
        encryption: true,
        versioning: true,
        path: '/blog',
        website: {
          indexDocument: 'index.html',
          errorDocument: '404.html',
        },
      },
      'logs': {
        encryption: true,
        versioning: false,
      },
      'backups': {
        encryption: true,
        versioning: true,
      },
      'email': {
        public: false,
        encryption: true,
        versioning: false,
      },
    },

    /**
     * Functions Configuration (optional)
     * Lambda functions for specific serverless workloads
     *
     * Note: Stacks uses Bun-based routing (./routes) for APIs, not Lambda functions.
     * Only add functions here for specific use cases like:
     * - Background job processing
     * - Event-driven tasks
     * - Image processing
     * - Scheduled tasks
     */
    functions: {
      // Example background worker (optional)
      // 'background-worker': {
      //   handler: 'worker.handler',
      //   runtime: 'nodejs20.x',
      //   timeout: 300,
      //   memorySize: 1024,
      // },
    },

    /**
     * Queue Configuration (SQS)
     * Background job processing, event-driven tasks, and scheduled work.
     *
     * Jobs defined in app/Jobs/*.ts are auto-discovered at deploy time
     * and scheduled via EventBridge rules targeting these queues.
     */
    queues: {
      jobs: {
        visibilityTimeout: 120,
        deadLetterQueue: true,
        maxReceiveCount: 3,
      },
      // Uncomment for ordered processing:
      // orders: {
      //   fifo: true,
      //   contentBasedDeduplication: true,
      // },
    },

    /**
     * Database Configuration (optional)
     */
    databases: {
      // Uncomment to add a database
      // 'main': {
      //   engine: 'postgres',
      //   instanceClass: 'db.t3.micro',
      //   storage: 20,
      //   username: 'admin',
      //   password: 'changeme123', // Use AWS Secrets Manager in production
      // },
    },

    /**
     * CDN Configuration
     * CloudFront distribution for global content delivery
     */
    cdn: {
      // Uncomment to enable CloudFront CDN
      // 'frontend': {
      //   origin: 'stacks-production-frontend.s3.us-east-1.amazonaws.com',
      //   customDomain: 'cdn.stacks-js.org',
      // },
    },

    /**
     * Redirects Configuration
     * Domain-level and path-level URL redirects.
     *
     * Domain redirects create S3 redirect buckets.
     * Path redirects create CloudFront Functions.
     */
    // redirects: {
    //   // Redirect these domains to your primary domain
    //   // domains: ['www.stacksjs.com', 'stacks.dev'],
    //   // target: 'stacksjs.com',
    //
    //   // Path-level redirects (source -> target)
    //   // paths: {
    //   //   '/old-page': '/new-page',
    //   //   '/blog/old-post': '/blog/new-post',
    //   // },
    // },

    /**
     * Cache Configuration (ElastiCache)
     * Redis or Memcached for in-memory caching
     */
    // Cache temporarily disabled for initial deployment - enable after stack is stable
    // cache: {
    //   type: 'redis',
    //   nodeType: 'cache.t3.micro',
    //   redis: {
    //     engineVersion: '7.1',
    //     numCacheNodes: 2,
    //     automaticFailoverEnabled: true,
    //     snapshotRetentionLimit: 7,
    //   },
    // },

    /**
     * Email Configuration (SES)
     * Amazon SES for transactional email sending
     *
     * Domain is auto-detected from dns.domain if not specified.
     * DNS records (SPF, DKIM, DMARC) are auto-created when hostedZoneId is available.
     *
     * Note: 'email' is not a valid property on InfrastructureConfig.
     * Uncomment and move to a supported config section when the type supports it.
     */
    // email: {
    //   domain: 'stacksjs.com',
    //   configurationSet: true,
    //   enableDkim: true,
    //   server: {
    //     enabled: true,
    //   },
    // },

    /**
     * Search Configuration (OpenSearch)
     * Full-text search engine powered by OpenSearch
     */
    // search: {
    //   instanceType: 't3.small.search',
    //   instanceCount: 1,
    //   volumeSize: 10,
    //   volumeType: 'gp3',
    //   encryption: {
    //     atRest: true,
    //     nodeToNode: true,
    //   },
    //   autoTune: true,
    // },

    /**
     * File System Configuration (EFS)
     * Elastic File System for shared storage across instances
     */
    // fileSystem: {
    //   shared: {
    //     encrypted: true,
    //     performanceMode: 'generalPurpose',
    //     throughputMode: 'bursting',
    //   },
    // },

    /**
     * AI Configuration (Bedrock)
     * Amazon Bedrock for AI/ML model access
     */
    // ai: {
    //   models: ['anthropic.claude-3-5-sonnet-20241022-v2:0'],
    //   allowStreaming: true,
    //   service: 'ecs', // 'ecs' | 'ec2' | 'lambda'
    // },

    /**
     * Tunnel Configuration
     *
     * Deploy a custom tunnel server for `buddy share`.
     * Only needed if you want your own tunnel domain — localtunnel.dev
     * is the shared Stacks default and requires no deployment.
     *
     * Set enabled: true and provide a custom domain to deploy a
     * dedicated tunnel server via `buddy deploy:tunnel`.
     */
    // tunnel: {
    //   enabled: false,
    //   // domain: 'tunnel.mycompany.com',  // must NOT be localtunnel.dev
    //   // region: 'us-east-1',
    //   // ssl: { enabled: true },
    // },

    /**
     * Monitoring Configuration (optional)
     */
    monitoring: {
      // Uncomment to add alarms
      // alarms: {
      //   'high-cpu': {
      //     metricName: 'CPUUtilization',
      //     namespace: 'AWS/EC2',
      //     threshold: 80,
      //     comparisonOperator: 'GreaterThanThreshold',
      //   },
      // },
    },
  },

  // The real `sites` block is defined near the top of this config. The
  // scaffold's placeholder used to live here too, and since a later duplicate
  // key wins in an object literal, it silently replaced the deployed site with
  // `/var/www/app` on `stacksjs.com` and dropped the port entirely.
}

// Stacks cloud configuration (for existing Stacks cloud features)
const config: CloudConfig = {
  // Add Stacks-specific cloud config here if needed
}

export default config

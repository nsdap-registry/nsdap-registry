import type { PantryConfig } from "ts-pantry";

/**
 * Pantry configuration for the Stacks project
 *
 * This file defines system-level dependencies managed by Pantry.
 * JavaScript/TypeScript dependencies remain in package.json.
 *
 * @see https://pantry.sh/docs/configuration
 */
export const config: PantryConfig = {
  /**
   * System dependencies with version constraints
   * These are binary tools and system packages required for development
   */
  dependencies: {
    "bun.com": "^1.3.0",
    "sqlite.org": "^3.47.2",
    "typesense.org": "*",
    // The extraction pipeline.
    //
    // poppler gives `pdftoppm` (rasterize a page for OCR), `pdftotext` (read a
    // text layer when one exists) and `pdfinfo` (page count). It is the right
    // renderer here and it installs cleanly; mupdf.com does not, because its
    // jbig2dec.com and harfbuzz.org dependencies have no downloadable build.
    //
    // tesseract still needs its German models, which ship separately from the
    // binary: `deu` and `deu_latf` from tesseract-ocr/tessdata_best. Note the
    // name: `deu_frak` exists only in the legacy tessdata repo and 404s.
    // Python 3.13 specifically, for the handwriting model runtime. Kraken
    // requires <3.14 and Pantry's default python is 3.14, so pinning the minor
    // version here is what makes `pantry install` produce a usable interpreter.
    'python.org': '^3.13.12',
    'poppler.freedesktop.org': '^26.3.0',
    'tesseract-ocr.github.io': '^5.5.4',
    // `craft` is not a system package — it ships as the `craft-native` npm
    // package (which provides the `craft` binary) and is declared in
    // package.json. Listing it here made Pantry look for `craft-native.org`
    // in its registry and fail the whole `pantry install` on every run.
    // Uncomment as needed:
    // 'redis.io': '^7.4.1',
    // 'mailpit.axllent.org': '^1.21.8',
    // 'openjdk.org': '^21.0.3.6',
    // 'rust-lang.org': '^1.74.1',
  },

  /**
   * Install packages globally (available system-wide)
   * Set to false to install locally in the project
   */
  global: false,

  /**
   * Service management configuration
   * Auto-start and manage databases and other services
   */
  services: {
    enabled: true,
    autoStart: true,

    /**
     * Database configuration
     * Automatically provisions and starts the database
     */
    database: {
      connection: "sqlite",
      name: "stacks",
      username: "root",
      password: "",
      authMethod: "trust",
    },

    /**
     * Commands to run after database setup
     * Useful for migrations and seeding
     */
    postDatabaseSetup: [
      "./buddy migrate",
      "./buddy seed",
      "./buddy search-engine:update --settings",
      "./buddy search-engine:update",
    ],

    /**
     * Framework-specific service detection
     */
    frameworks: {
      enabled: true,
      stacks: {
        enabled: true,
        autoDetect: true,
      },
    },
  },

  /**
   * Project-level lifecycle hooks
   */
  preSetup: {
    enabled: false,
    commands: [],
  },

  postSetup: {
    enabled: true,
    commands: [
      {
        name: "Generate model files",
        command: "./buddy",
        args: ["generate:model-files"],
        description: "Generate TypeScript model files from database schema",
        required: false,
      },
    ],
  },

  preActivation: {
    enabled: false,
    commands: [],
  },

  postActivation: {
    enabled: false,
    commands: [],
  },

  /**
   * Cache configuration for faster installations
   */
  cache: {
    enabled: true,
    maxSize: 2048, // 2GB
    ttlHours: 168, // 1 week
    autoCleanup: true,
    compression: true,
  },

  /**
   * Network settings
   */
  network: {
    timeout: 30000,
    maxConcurrent: 5,
    retries: 3,
    followRedirects: true,
  },

  /**
   * Security settings
   */
  security: {
    verifySignatures: true,
    checkVulnerabilities: true,
    allowUntrusted: false,
  },

  /**
   * Logging configuration
   */
  logging: {
    level: "info",
    toFile: false,
    timestamps: true,
    json: false,
  },

  /**
   * Update policies
   */
  updates: {
    checkForUpdates: true,
    autoUpdate: false,
    checkFrequency: 24,
    includePrereleases: false,
    channels: ["stable"],
  },

  /**
   * Resource management
   */
  resources: {
    autoCleanup: true,
    keepVersions: 3,
  },

  /**
   * Environment profiles for different contexts
   */
  profiles: {
    active: "development",
    development: {
      verbose: true,
      logging: {
        level: "debug",
      },
    },
    production: {
      verbose: false,
      logging: {
        level: "warn",
      },
      cache: {
        maxSize: 4096, // 4GB for production
      },
    },
    ci: {
      verbose: true,
      autoInstall: true,
      cache: {
        enabled: false,
      },
    },
  },

  /**
   * Verbose output
   */
  verbose: true,

  /**
   * Installation path for packages
   */
  installPath: "/usr/local",

  /**
   * Auto-install missing dependencies
   */
  autoInstall: true,

  /**
   * Install runtime dependencies
   */
  installDependencies: false,

  /**
   * Install build-time dependencies
   */
  installBuildDeps: false,
};

export default config;

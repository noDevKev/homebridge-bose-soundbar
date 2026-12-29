import { join } from 'node:path';
import type { API, Characteristic, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig, Service } from 'homebridge';
import { BoseAuth } from './boseAuth.js';
import { BoseSpeaker } from './boseSpeaker.js';
import { SoundbarAccessory } from './accessory.js';
import { type DeviceConfig, PLATFORM_NAME, PLUGIN_NAME } from './settings.js';

export class BoseSoundbarPlatform implements DynamicPlatformPlugin {
  readonly Service: typeof Service;
  readonly Characteristic: typeof Characteristic;
  private readonly cached = new Map<string, PlatformAccessory>();
  private readonly speakers: BoseSpeaker[] = [];

  constructor(
    readonly log: Logging,
    readonly config: PlatformConfig,
    readonly api: API,
  ) {
    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;

    api.on('didFinishLaunching', () => this.setup());
    api.on('shutdown', () => this.speakers.forEach((s) => s.stop()));
  }

  configureAccessory(accessory: PlatformAccessory): void {
    this.cached.set(accessory.UUID, accessory);
  }

  private setup(): void {
    const devices = (this.config.devices ?? []) as DeviceConfig[];
    const { email, password } = this.config as { email?: string; password?: string };

    if (!email || !password) {
      this.log.error('Bose account email and password are required in the plugin config.');
      return;
    }

    const auth = new BoseAuth(this.log, email, password, join(this.api.user.storagePath(), 'bose-soundbar-tokens.json'));
    const active = new Set<string>();

    for (const dev of devices) {
      if (!dev.host) {
        this.log.warn(`Skipping "${dev.name ?? 'unnamed'}": no IP address set.`);
        continue;
      }
      const name = dev.name || 'Soundbar';
      const uuid = this.api.hap.uuid.generate(`bose-soundbar:${dev.host}`);
      active.add(uuid);

      let accessory = this.cached.get(uuid);
      if (!accessory) {
        this.log.info(`Adding ${name} (${dev.host})`);
        accessory = new this.api.platformAccessory(name, uuid);
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      }

      const speaker = new BoseSpeaker(this.log, name, dev.host, auth, dev.deviceId || undefined);
      this.speakers.push(speaker);
      new SoundbarAccessory(this, accessory, speaker, name, dev.maxVolume ?? 100, dev.dialogueSwitch !== false);
      speaker.start();
    }

    const stale = [...this.cached.values()].filter((a) => !active.has(a.UUID));
    if (stale.length) {
      this.log.info(`Removing ${stale.length} soundbar(s) no longer in the config`);
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
    }
  }
}

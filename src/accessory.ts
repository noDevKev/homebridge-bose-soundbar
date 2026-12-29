import type { CharacteristicValue, PlatformAccessory, Service } from 'homebridge';
import type { BoseSoundbarPlatform } from './platform.js';
import type { AudioModeState, BoseSpeaker, VolumeState } from './boseSpeaker.js';

const SLIDER_DEBOUNCE_MS = 250;

/**
 * Exposes the soundbar as a Lightbulb:
 *   On         ⇄ not muted
 *   Brightness ⇄ volume (0–100%, where 100% = maxVolume)
 * plus an optional Switch "Dialogue Mode" ⇄ /audio/mode DIALOG vs NORMAL.
 */
export class SoundbarAccessory {
  private readonly service: Service;
  private state?: VolumeState;
  private pendingVolume?: number;
  private debounce?: NodeJS.Timeout;
  private dialogue?: Service;
  private mode?: AudioModeState;

  constructor(
    private readonly platform: BoseSoundbarPlatform,
    accessory: PlatformAccessory,
    private readonly speaker: BoseSpeaker,
    private readonly name: string,
    private readonly maxVolume: number,
    dialogueSwitch: boolean,
  ) {
    const { Service, Characteristic } = platform;

    accessory.getService(Service.AccessoryInformation)!
      .setCharacteristic(Characteristic.Manufacturer, 'Bose')
      .setCharacteristic(Characteristic.Model, 'Smart Soundbar')
      .setCharacteristic(Characteristic.SerialNumber, accessory.UUID.slice(0, 12));

    this.service = accessory.getService(Service.Lightbulb) ?? accessory.addService(Service.Lightbulb, name);
    this.service.setCharacteristic(Characteristic.Name, name);

    this.service.getCharacteristic(Characteristic.On)
      .onGet(() => !this.current().muted)
      .onSet((v) => this.setOn(v));

    this.service.getCharacteristic(Characteristic.Brightness)
      .onGet(() => this.toPercent(this.current().value))
      .onSet((v) => this.setBrightness(v));

    const existing = accessory.getServiceById(Service.Switch, 'dialogue');
    if (dialogueSwitch) {
      const label = `${name} Dialogue Mode`;
      this.dialogue = existing ?? accessory.addService(Service.Switch, label, 'dialogue');
      this.dialogue.setCharacteristic(Characteristic.Name, label);
      if (!this.dialogue.testCharacteristic(Characteristic.ConfiguredName)) {
        this.dialogue.addOptionalCharacteristic(Characteristic.ConfiguredName);
        this.dialogue.setCharacteristic(Characteristic.ConfiguredName, label);
      }
      this.dialogue.getCharacteristic(Characteristic.On)
        .onGet(() => this.isDialogue(this.currentMode().value))
        .onSet((v) => this.setDialogue(v as boolean));
    } else if (existing) {
      accessory.removeService(existing);
    }

    speaker.on('volume', (v) => this.update(v));
    speaker.on('audioMode', (m) => this.updateMode(m));
    speaker.on('disconnected', () => {
      this.state = undefined;
      this.mode = undefined;
    });
  }

  private current(): VolumeState {
    if (!this.state) {
      // Shows "No Response" in the Home app instead of a stale value.
      throw new this.platform.api.hap.HapStatusError(this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
    return this.state;
  }

  private update(v: VolumeState): void {
    const changed = !this.state || this.state.value !== v.value || this.state.muted !== v.muted;
    this.state = v;
    if (changed) {
      this.platform.log.debug(`[${this.name}] volume=${v.value} muted=${v.muted}`);
    }
    // Don't fight the slider while the user is still dragging it.
    if (this.pendingVolume === undefined) {
      this.service.updateCharacteristic(this.platform.Characteristic.Brightness, this.toPercent(v.value));
    }
    this.service.updateCharacteristic(this.platform.Characteristic.On, !v.muted);
  }

  // ---- dialogue mode -----------------------------------------------------

  private isDialogue(value: string): boolean {
    return /DIALOG/i.test(value);
  }

  private currentMode(): AudioModeState {
    if (!this.mode) {
      throw new this.platform.api.hap.HapStatusError(this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
    return this.mode;
  }

  private updateMode(m: AudioModeState): void {
    // Notifications may omit the supported list; keep the one we learned at connect.
    this.mode = { value: m.value, supportedValues: m.supportedValues.length ? m.supportedValues : this.mode?.supportedValues ?? [] };
    this.dialogue?.updateCharacteristic(this.platform.Characteristic.On, this.isDialogue(m.value));
  }

  private async setDialogue(on: boolean): Promise<void> {
    const { value, supportedValues } = this.currentMode();
    if (this.isDialogue(value) === on) {
      return;
    }
    const target = on
      ? supportedValues.find((v) => this.isDialogue(v)) ?? 'DIALOG'
      : supportedValues.find((v) => /^NORMAL$/i.test(v)) ?? supportedValues.find((v) => !this.isDialogue(v)) ?? 'NORMAL';
    this.platform.log.info(`[${this.name}] Dialogue mode ${on ? 'on' : 'off'} (audio mode ${target})`);
    try {
      this.updateMode(await this.speaker.setAudioMode(target));
    } catch (e) {
      this.platform.log.error(`[${this.name}] ${(e as Error).message}`);
      throw new this.platform.api.hap.HapStatusError(this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
  }

  // ---- volume / mute ----------------------------------------------------

  private async setOn(value: CharacteristicValue): Promise<void> {
    const muted = !value;
    if (this.current().muted === muted) {
      return;
    }
    this.platform.log.info(`[${this.name}] ${muted ? 'Muting' : 'Unmuting'}`);
    await this.call(() => this.speaker.setMuted(muted));
  }

  private async setBrightness(value: CharacteristicValue): Promise<void> {
    this.current(); // throws if offline
    this.pendingVolume = this.toVolume(value as number);
    clearTimeout(this.debounce);
    this.debounce = setTimeout(() => {
      const target = this.pendingVolume!;
      this.pendingVolume = undefined;
      this.platform.log.info(`[${this.name}] Setting volume to ${target}`);
      void this.call(() => this.speaker.setVolume(target)).catch(() => undefined);
    }, SLIDER_DEBOUNCE_MS);
  }

  private async call(fn: () => Promise<VolumeState>): Promise<void> {
    try {
      this.update(await fn());
    } catch (e) {
      this.platform.log.error(`[${this.name}] ${(e as Error).message}`);
      throw new this.platform.api.hap.HapStatusError(this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
  }

  private toPercent(volume: number): number {
    return Math.max(0, Math.min(100, Math.round((volume / this.maxVolume) * 100)));
  }

  private toVolume(percent: number): number {
    return Math.max(0, Math.min(this.maxVolume, Math.round((percent / 100) * this.maxVolume)));
  }
}

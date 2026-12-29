export const PLATFORM_NAME = 'BoseSoundbar';
export const PLUGIN_NAME = 'homebridge-bose-soundbar';

export interface DeviceConfig {
  name: string;
  host: string;
  deviceId?: string;
  maxVolume?: number;
  dialogueSwitch?: boolean;
}

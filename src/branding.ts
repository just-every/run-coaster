import { ink } from './base/theme-frame';
import config from './branding.json';

export const branding: { name: string; primaryColor: string; newClaimHelp?: string; claimTitlePlaceholder?: string } = config;

const colour = branding.primaryColor;
const textColour = ink(colour);
export const workspaceBrandStyle = /^#[0-9a-f]{6}$/i.test(colour) && colour.toLowerCase() !== '#1e9e3a'
  ? `:root {
    --app-kelly: ${textColour === '#000000' ? `color-mix(in srgb, ${colour} 48%, black)` : colour};
    --app-active: color-mix(in srgb, ${colour} 8%, white);
    --app-active-ink: color-mix(in srgb, ${colour} 75%, black);
    --app-gradient: ${colour};
    --app-tile-wash: color-mix(in srgb, ${colour} 13%, white);
    --app-tile-edge: color-mix(in srgb, ${colour} 30%, white);
    --button: ${colour};
    --button-hover: ${colour};
    --app-on-brand: ${textColour};
  }`
  : '';

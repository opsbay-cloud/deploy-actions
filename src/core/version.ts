// The release version is injected by build.mjs; a source checkout (tests) reports "dev".
declare const OPSBAY_ACTIONS_VERSION: string | undefined;

export const VERSION: string = typeof OPSBAY_ACTIONS_VERSION === 'string' ? OPSBAY_ACTIONS_VERSION : 'dev';

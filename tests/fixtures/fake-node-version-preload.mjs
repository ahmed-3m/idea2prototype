// Test-only preload (node --import): reports Node v18.16.0 so a command can
// be observed below the engine floor without an old runtime. The engine
// itself is unchanged.
Object.defineProperty(process, 'version', { value: 'v18.16.0', configurable: true });
if (process.version !== 'v18.16.0') throw new Error('fake node version not applied');

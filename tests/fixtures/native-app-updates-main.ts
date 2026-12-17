import { app } from 'electron';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import electronUpdater from 'electron-updater';
import { dump } from 'js-yaml';
import { startApplication } from '../../electron/application';
import { AppUpdates } from '../../electron/app-updates';
import { nativeUpdateTransport } from '../../electron/native-app-updates';

const root = process.env.SWAPDESK_TEST_ROOT, url = process.env.SWAPDESK_OWNED_UPDATE_URL;
if (!root || !url || app.isPackaged || !existsSync(join(root, '.updates-fixture-owned')) || !/^http:\/\/127\.0\.0\.1:\d+\/$/.test(url)) throw new Error('Native update test requires an explicit owned loopback feed');
class OwnedMacUpdater extends electronUpdater.MacUpdater {
  constructor() {
    super({ provider: 'generic', url: url!, useMultipleRangeRequest: false });
    Object.defineProperty(this.app, 'baseCachePath', { value: join(root!, 'update-cache') });
    const config = join(root!, 'owned-app-update.yml');
    writeFileSync(config, dump({ provider: 'generic', url, updaterCacheDirName: 'owned-sdk-cache' }));
    this.updateConfigPath = config; this.forceDevUpdateConfig = true; this.disableDifferentialDownload = true;
  }
}
startApplication({ updatesFactory: async () => {
  const transport = nativeUpdateTransport(new OwnedMacUpdater(), null);
  transport.install = () => { throw new Error('Owned SDK download check refuses native installation'); };
  return new AppUpdates(app.getVersion(), transport);
} });

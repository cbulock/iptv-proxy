import { describe, it, before, after, afterEach } from 'mocha';
import { expect } from 'chai';
import nock from 'nock';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { closeDatabase, initDatabase } from '../../libs/database.js';
import { replaceChannelSnapshot } from '../../libs/channel-snapshot-service.js';
import { runHealthCheck } from '../../scripts/check-channel-health.js';

describe('check-channel-health', () => {
  let previousDataPath;
  let dataDir;

  before(async function () {
    // The fresh SQLite fixture runs every migration before the probes begin.
    this.timeout(30000);
    previousDataPath = process.env.DATA_PATH;
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'iptv-channel-health-'));
    process.env.DATA_PATH = dataDir;
    initDatabase();
  });

  after(async () => {
    nock.cleanAll();
    nock.enableNetConnect();

    if (!dataDir) return;
    closeDatabase();
    if (previousDataPath === undefined) delete process.env.DATA_PATH;
    else process.env.DATA_PATH = previousDataPath;
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  afterEach(() => {
    nock.cleanAll();
  });

  it('checks HDHomeRun channels via device /discover.json, not individual stream URLs', async () => {
    // Both channels belong to the same device; discover.json should be called only once.
    const channels = [
      {
        name: 'CBS',
        tvg_id: '5.1',
        guideNumber: '5.1',
        url: '/stream/HDHomeRun/CBS',
        original_url: 'http://hdhomerun.local:5004/auto/v5.1',
        source: 'HDHomeRun',
        hdhomerun: {
          deviceID: 'AABBCCDD',
          baseURL: 'http://hdhomerun.local:5004',
          model: 'HDTC-2US',
        },
      },
      {
        name: 'NBC',
        tvg_id: '6.1',
        guideNumber: '6.1',
        url: '/stream/HDHomeRun/NBC',
        original_url: 'http://hdhomerun.local:5004/auto/v6.1',
        source: 'HDHomeRun',
        hdhomerun: {
          deviceID: 'AABBCCDD',
          baseURL: 'http://hdhomerun.local:5004',
          model: 'HDTC-2US',
        },
      },
    ];

    replaceChannelSnapshot(channels);

    // Expect exactly one call to the device discover endpoint
    nock('http://hdhomerun.local:5004')
      .get('/discover.json')
      .once()
      .reply(200, { DeviceID: 'AABBCCDD', BaseURL: 'http://hdhomerun.local:5004' });

    // Stream URLs must NOT be called — doing so would start video encoding on the device.
    // Register mocks for them; if they get called they will be consumed and the pending-mocks
    // assertion below will fail.
    nock('http://hdhomerun.local:5004')
      .get('/auto/v5.1')
      .reply(200, 'mpegts-data', { 'Content-Type': 'video/mp2t' });
    nock('http://hdhomerun.local:5004')
      .get('/auto/v6.1')
      .reply(200, 'mpegts-data', { 'Content-Type': 'video/mp2t' });

    const result = await runHealthCheck();

    expect(result['5.1']).to.equal('online');
    expect(result['6.1']).to.equal('online');

    // Both stream mocks should still be pending (never called)
    expect(nock.pendingMocks()).to.have.lengthOf(2);
  });

  it('marks HDHomeRun channels offline when the device is unreachable', async () => {
    const channels = [
      {
        name: 'CBS',
        tvg_id: '5.1',
        guideNumber: '5.1',
        url: '/stream/HDHomeRun/CBS',
        original_url: 'http://offline-device.local:5004/auto/v5.1',
        source: 'HDHomeRun',
        hdhomerun: {
          deviceID: 'DEADBEEF',
          baseURL: 'http://offline-device.local:5004',
          model: 'HDTC-2US',
        },
      },
    ];

    replaceChannelSnapshot(channels);

    nock('http://offline-device.local:5004')
      .get('/discover.json')
      .replyWithError('connect ECONNREFUSED');

    const result = await runHealthCheck();
    expect(result['5.1']).to.equal('offline');
  });

  it('uses device discover for HDHomeRun and stream probe for regular channels together', async () => {
    const channels = [
      {
        name: 'CBS',
        tvg_id: '5.1',
        guideNumber: '5.1',
        url: '/stream/HDHomeRun/CBS',
        original_url: 'http://hdhomerun2.local:5004/auto/v5.1',
        source: 'HDHomeRun',
        hdhomerun: {
          deviceID: 'AABBCCDD',
          baseURL: 'http://hdhomerun2.local:5004',
          model: 'HDTC-2US',
        },
      },
      {
        name: 'Regular Channel',
        tvg_id: 'regular.1',
        url: 'http://m3u-source.example/stream/regular',
        original_url: 'http://m3u-source.example/stream/regular',
        source: 'M3USource',
      },
    ];

    replaceChannelSnapshot(channels);

    // HDHomeRun: device-level check only
    nock('http://hdhomerun2.local:5004')
      .get('/discover.json')
      .reply(200, { DeviceID: 'AABBCCDD', BaseURL: 'http://hdhomerun2.local:5004' });

    // Regular channel: stream probe (HEAD first)
    nock('http://m3u-source.example')
      .head('/stream/regular')
      .reply(200, '', { 'Content-Type': 'video/mp2t' });

    const result = await runHealthCheck();
    expect(result['5.1']).to.equal('online');
    expect(result['regular.1']).to.equal('online');
  });
});

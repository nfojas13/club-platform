import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import type { Logger } from 'pino';
import { LOGGER } from '../../common/tokens.js';
import { Database } from '../../db/index.js';
import { readLiveMap } from '../../db/live-map-repository.js';
import { LiveHosts } from '../devices/index.js';
import { MapChannel } from '../realtime/index.js';
import { MapReader, type MapView } from './map-reader.js';

/** How often connected PCs are checked for one that went silent without closing. */
const SILENCE_CHECK_MS = 500;

/** Holds the process's one map reader and gives it the signals of the triggers and of `LiveHosts`. */
@Injectable()
export class LiveMapService implements OnModuleInit, OnModuleDestroy {
  readonly #reader: MapReader;
  #unwatch: (() => void) | undefined;
  #check: NodeJS.Timeout | undefined;

  constructor(
    @Inject(Database) database: Database,
    @Inject(LiveHosts) private readonly live: LiveHosts,
    @Inject(MapChannel) private readonly channel: MapChannel,
    @Inject(LOGGER) logger: Logger,
  ) {
    this.#reader = new MapReader({
      read: (request) => readLiveMap(database, request),
      connected: (deviceId) => live.answers(deviceId),
      sockets: channel,
      logger,
    });
  }

  onModuleInit(): void {
    this.channel.listen(this.#reader);
    this.#unwatch = this.live.watch((deviceId) => this.#reader.device(deviceId));
    this.#check = setInterval(() => this.live.check(), SILENCE_CHECK_MS);
  }

  onModuleDestroy(): void {
    clearInterval(this.#check);
    this.#unwatch?.();
    this.#reader.stop();
  }

  get(branchId: string): Promise<MapView> {
    return this.#reader.map(branchId);
  }
}

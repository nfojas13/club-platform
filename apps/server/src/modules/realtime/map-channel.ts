import { Injectable } from '@nestjs/common';

/** What the gateway hands to the live map. */
export interface MapSignals {
  /** A notification of the map's triggers, as received. */
  notification(payload: string): void;
  /** The LISTEN connection was lost: signals are being missed, and every socket was closed. */
  lost(): void;
}

/** What the live map asks of the manager sockets. */
export interface MapSockets {
  mapSubscribed(branchId: string): boolean;
  publishMap(branchId: string, message: string): void;
  /** Closes the subscribers of one branch's map, or of every map, with 1013. */
  closeMap(branchId?: string): void;
}

/**
 * Joins the live map (module `live-map`) to the manager sockets, which exist only once the HTTP
 * server does.
 */
@Injectable()
export class MapChannel implements MapSignals, MapSockets {
  #signals: MapSignals | undefined;
  #sockets: MapSockets | undefined;

  listen(signals: MapSignals): void {
    this.#signals = signals;
  }

  bind(sockets: MapSockets): void {
    this.#sockets = sockets;
  }

  notification(payload: string): void {
    this.#signals?.notification(payload);
  }

  lost(): void {
    this.#signals?.lost();
  }

  mapSubscribed(branchId: string): boolean {
    return this.#sockets?.mapSubscribed(branchId) ?? false;
  }

  publishMap(branchId: string, message: string): void {
    this.#sockets?.publishMap(branchId, message);
  }

  closeMap(branchId?: string): void {
    this.#sockets?.closeMap(branchId);
  }
}

const pollGap = 15;
const pollLimit = 8;

function findAttemptEntry(ticket, attempt) {
  if (typeof performance !== 'object' || typeof performance.getEntriesByType !== 'function') {
    return null;
  }
  if (typeof location !== 'object' || !location?.origin) return null;
  let found = null;
  for (const entry of performance.getEntriesByType('resource')) {
    let url;
    try {
      url = new URL(entry.name);
    } catch {
      continue;
    }
    if (url.origin !== location.origin) continue;
    if (url.searchParams.get('run') !== ticket.run) continue;
    if (url.searchParams.get('slot') !== ticket.slot) continue;
    if (url.searchParams.get('try') !== String(attempt)) continue;
    found = entry;
  }
  return found;
}

async function measureAttempt(ticket, attempt) {
  for (let round = 0; round < pollLimit; round += 1) {
    const entry = findAttemptEntry(ticket, attempt);
    if (entry) return entry.encodedBodySize;
    await new Promise(resolve => setTimeout(resolve, pollGap));
  }
  return null;
}

function smallest(variants) {
  return Math.min(...variants.map(variant => variant.bytes));
}

// 一轮实际正文字节额度。候选先预留后发送：失败响应按真实到达的正文计实耗，
// 未发候选的预留如数释放；必需位未了时为其最小可完成组合留存额度。
export class BodyAllowance {
  #limit;
  #measure;
  #printed = 0;
  #failed = 0;
  #released = 0;
  #reserved = 0;
  #grants = 0;
  #denied = [];
  #required = new Map();
  #inflight = new Map();

  constructor(plan, options = {}) {
    const limit = options.limit ?? plan.settings.budget ?? 0;
    if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError('Invalid body allowance');
    this.#limit = limit > 0 ? limit : null;
    this.#measure = options.measure ?? measureAttempt;
    for (const slot of plan.slots) {
      if (slot.required) this.#required.set(slot.key, smallest(slot.asset.variants));
    }
  }

  get limited() {
    return this.#limit !== null;
  }

  get #spent() {
    return this.#printed + this.#failed;
  }

  get #available() {
    return this.#limit - this.#spent - this.#reserved;
  }

  #holdback(exceptKey) {
    let sum = 0;
    for (const [key, min] of this.#required) {
      if (key === exceptKey) continue;
      sum += Math.max(0, min - (this.#inflight.get(key) ?? 0));
    }
    return sum;
  }

  permit(slot, bytes, label) {
    if (!this.limited) return { slot: slot.key, bytes, label, closed: false };
    const room = this.#available - this.#holdback(slot.required ? slot.key : null);
    if (bytes > room) {
      this.#denied.push({ slot: slot.key, label, bytes });
      return null;
    }
    this.#reserved += bytes;
    this.#grants += 1;
    if (slot.required) {
      this.#inflight.set(slot.key, (this.#inflight.get(slot.key) ?? 0) + bytes);
    }
    return { slot: slot.key, bytes, label, closed: false };
  }

  measure(ticket, attempt) {
    return this.#measure(ticket, attempt);
  }

  #untrack(permit) {
    if (this.#inflight.has(permit.slot)) {
      const left = this.#inflight.get(permit.slot) - permit.bytes;
      if (left > 0) this.#inflight.set(permit.slot, left);
      else this.#inflight.delete(permit.slot);
    }
  }

  #close(permit) {
    if (!this.limited || permit.closed) return false;
    permit.closed = true;
    this.#reserved -= permit.bytes;
    this.#untrack(permit);
    return true;
  }

  settlePrinted(permit, actual) {
    if (!this.#close(permit)) return;
    this.#released += Math.max(0, permit.bytes - actual);
    this.#printed += actual;
  }

  settleFailed(permit, actual) {
    if (!this.#close(permit)) return;
    const real = Number.isFinite(actual) ? Math.min(actual, permit.bytes) : permit.bytes;
    this.#released += permit.bytes - real;
    this.#failed += real;
  }

  release(permit) {
    if (!this.#close(permit)) return;
    this.#released += permit.bytes;
  }

  settleSlot(slot) {
    this.#required.delete(slot.key);
    this.#inflight.delete(slot.key);
  }

  snapshot() {
    return {
      limited: this.limited,
      limit: this.#limit,
      printed: this.#printed,
      failed: this.#failed,
      spent: this.#spent,
      released: this.#released,
      reserved: this.#reserved,
      remaining: this.limited ? this.#available : null,
      holdback: this.#holdback(null),
      grants: this.#grants,
      denied: this.#denied.map(item => ({ ...item }))
    };
  }
}

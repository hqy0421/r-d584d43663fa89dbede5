import { rescueOrder } from '../plan/catalog.mjs';
import { requestImage } from './request.mjs';

export async function resolvePlate(slot, signal, observe, request = requestImage, allowance = null) {
  const variants = slot.asset.variants;
  const tried = new Set();
  const attempts = [];
  const capture = sample => {
    attempts.push(sample);
    observe(sample);
  };
  const send = async (chosen, responsive) => {
    const need = responsive ? Math.max(...chosen.map(variant => variant.bytes)) : chosen[0].bytes;
    const label = responsive ? 'srcset 全集' : chosen[0].width + 'w 单档';
    const permit = allowance ? allowance.permit(slot, need, label) : null;
    if (allowance && !permit) return null;
    const attempt = attempts.length;
    let result;
    try {
      result = await request(slot, chosen, attempt, signal, capture, responsive);
    } catch (error) {
      if (allowance) allowance.release(permit);
      throw error;
    }
    if (allowance) {
      if (result.image) {
        allowance.settlePrinted(permit, result.variant.bytes);
      } else {
        const actual = await allowance.measure(slot.ticket, attempt);
        allowance.settleFailed(permit, actual);
      }
    }
    return result;
  };
  let result = await send(variants, true);
  if (result?.image) return { ...result, attempts };
  if (result?.variant) tried.add(result.variant.path);
  const rescues = rescueOrder(variants, slot.target, tried);
  for (const variant of rescues) {
    signal.throwIfAborted();
    result = await send([variant], false);
    if (result?.image) return { ...result, attempts };
  }
  return {
    image: null,
    variant: null,
    sample: result ? result.sample : null,
    attempts
  };
}

export function dispatchSlots(plan, pool, signal, observer, consume, allowance = null) {
  const jobs = plan.slots.map(slot => {
    observer.queued(slot);
    return pool.submit(async () => {
      observer.admitted(slot);
      const result = await resolvePlate(slot, signal, sample => observer.attempt(slot, sample),
        requestImage, allowance);
      signal.throwIfAborted();
      return consume(slot, result);
    }, signal);
  });
  return Promise.allSettled(jobs);
}

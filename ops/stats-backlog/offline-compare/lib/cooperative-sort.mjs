// Stable sorting with bounded native runs. Preserve the scan order of equal timestamp orders.
export async function sortCooperatively(values, compare, cooperate, retain) {
  const run = 256;
  if (values.length <= run) {
    values.sort(compare);
    return values;
  }
  const bytes = values.length * 8 + run * 16 + 128;
  retain(bytes);
  try {
    let source = new Array(values.length), target = values;
    for (let start = 0; start < values.length; start += run) {
      const sorted = values.slice(start, start + run).sort(compare);
      for (let offset = 0; offset < sorted.length; offset++) source[start + offset] = sorted[offset];
      await cooperate();
    }
    for (let width = run; width < values.length; width *= 2) {
      for (let start = 0; start < values.length; start += width * 2) {
        const middle = Math.min(start + width, values.length), end = Math.min(middle + width, values.length);
        let left = start, right = middle;
        for (let at = start; at < end; at++) {
          if ((at % 64) === 0) await cooperate();
          // A comparison yielding NaN is a tie in Array.sort.
          target[at] = right >= end || (left < middle && !(compare(source[left], source[right]) > 0))
            ? source[left++] : source[right++];
        }
      }
      [source, target] = [target, source];
    }
    if (source !== values) for (let at = 0; at < values.length; at++) {
      if ((at % 64) === 0) await cooperate();
      values[at] = source[at];
    }
    return values;
  } finally {
    retain(-bytes);
  }
}

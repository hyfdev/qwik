import { requestPreload } from '../../preloader/bridge';
import { getPlatform, noteImportedModule, toImportUrl } from '../platform/platform';
import { registerSingleton } from '../singletons';
import type { Props } from '../jsx/jsx-runtime';
import { computedsMadeBy } from '../serdes/page-state';
import type { Container, HostElement } from '../types';
import { _CONST_PROPS, _VAR_PROPS } from '../utils/constants';
import { Brand, hasBrand } from '../utils/brand';
import { ELEMENT_SEQ } from '../utils/markers';
import { isPromise } from '../utils/promises';
import type { ValueOrPromise } from '../utils/types';
import { qTest } from '../utils/qdev';
import { qrlCaptureRootIds } from './capture-deltas';
import { markQrlImportError, type QRLInternal } from './qrl-class';
import { isQrl } from './qrl-utils';
import {
  findReachableCode,
  startFromValues,
  type FoundQrl,
  type ReachableCode,
} from './reachable-code';

const CODE_WAIT_TIMEOUT = 10_000;

const imported = /*#__PURE__*/ registerSingleton('importedCode', () => new Set<string>());

const lastWaits = /*#__PURE__*/ registerSingleton(
  'codeWaits',
  () => new WeakMap<object, Promise<void>>()
);

const ignore = () => {};

const loadChunks = (container: Container, code: ReachableCode): Promise<void> | undefined => {
  const element = (container as { element?: Element }).element;
  const loads: Promise<unknown>[] = [];
  const toPreload: string[] = [];
  const load = (key: string, chunk: string, start: () => ValueOrPromise<unknown>) => {
    if (imported.has(key)) {
      return;
    }
    imported.add(key);
    toPreload.push(chunk);
    try {
      const loading = start();
      if (isPromise(loading)) {
        loads.push(loading.then(ignore, ignore));
      }
    } catch {
      // ignore
    }
  };
  for (let i = 0; i < code.$logic$.length; i++) {
    const found: FoundQrl = code.$logic$[i];
    const qrl = found.$qrl$;
    if (!qrl) {
      load(found.$symbol$, found.$chunk$, () =>
        getPlatform().importSymbol(element, found.$chunk$, found.$symbol$)
      );
    } else if (!qrl.resolved) {
      loads.push(qrl.resolve(container).then(ignore, ignore));
    }
  }
  for (let i = 0; element && i < code.$logicChunks$.length; i++) {
    const chunk = code.$logicChunks$[i];
    load(chunk, chunk, () =>
      import(/* @vite-ignore */ toImportUrl(element, chunk)).then((mod) =>
        noteImportedModule(element, mod)
      )
    );
  }
  if (toPreload.length) {
    requestPreload(toPreload, 1);
  }
  return loads.length ? Promise.all(loads).then(ignore) : undefined;
};

export type CodeStart = {
  $roots$: number[];
  $qrls$: FoundQrl[];
  $loads$?: Promise<unknown>[];
  $chunks$?: string[];
};

export const codeStartOf = (qrl: QRLInternal): CodeStart => {
  const captures = qrl.$captures$;
  imported.add(qrl.$symbol$);
  if (!qrl.resolved && qrl.$chunk$) {
    requestPreload(qrl.$chunk$, 1);
  }
  const start: CodeStart = {
    $roots$: typeof captures === 'string' ? qrlCaptureRootIds(captures) : [],
    $qrls$: [{ $chunk$: qrl.$chunk$ || '', $symbol$: qrl.$symbol$ }],
  };
  if (captures && typeof captures !== 'string') {
    startFromValues(captures, start.$roots$, start.$qrls$);
  }
  return start;
};

const propValueOf = (value: unknown): unknown => {
  if (!hasBrand(value, Brand.WrappedSignal)) {
    return value;
  }
  try {
    return (value as { untrackedValue: unknown }).untrackedValue;
  } catch {
    return undefined;
  }
};

export const renderStartOf = (
  container: Container,
  host: HostElement,
  render: unknown,
  props: Props | null,
  isAfterRender = true
): CodeStart => {
  const captures = isQrl(render) ? render.$captures$ : null;
  const start: CodeStart = {
    $roots$: typeof captures === 'string' ? qrlCaptureRootIds(captures) : [],
    $qrls$: [],
  };
  const held: unknown[] = typeof captures === 'string' || !captures ? [] : captures.slice();
  const varProps = props && (props as any)[_VAR_PROPS];
  const propsObjects = varProps ? [varProps, (props as any)[_CONST_PROPS]] : [props];
  for (let i = 0; i < propsObjects.length; i++) {
    const values = propsObjects[i];
    if (values && typeof values === 'object') {
      const keys = Object.keys(values);
      for (let j = 0; j < keys.length; j++) {
        const field = Object.getOwnPropertyDescriptor(values, keys[j]);
        if (field && 'value' in field) {
          held.push(propValueOf(field.value));
        }
      }
    }
  }
  const seq = isAfterRender && container.getHostProp<unknown[]>(host, ELEMENT_SEQ);
  if (seq) {
    held.push(...seq);
  }
  const made = isAfterRender && computedsMadeBy.get(host);
  if (made) {
    computedsMadeBy.delete(host);
    held.push(...made);
  }
  startFromValues(
    isAfterRender ? held : held.filter((value) => !isQrl(value)),
    start.$roots$,
    start.$qrls$
  );
  return start;
};

export const whenCodeReady = <T>(
  container: Container,
  start: CodeStart,
  run: () => ValueOrPromise<T>,
  onStall: (error: Error) => void,
  isRender?: boolean
): ValueOrPromise<T | undefined> => {
  let loading: Promise<unknown> | undefined;
  try {
    const code = findReachableCode(container, start.$roots$, start.$qrls$);
    if (start.$chunks$) {
      code.$logicChunks$.push(...start.$chunks$);
    }
    loading = loadChunks(container, code);
    if (!isRender && code.$renderChunks$.length) {
      requestPreload(code.$renderChunks$, 1);
    }
  } catch {
    // ignore
  }
  if (start.$loads$?.length) {
    loading = Promise.all([loading, ...start.$loads$]);
  }
  if (!loading) {
    return run();
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waited = Promise.race([
    loading.then(() => true),
    new Promise<false>((resolve) => (timer = setTimeout(resolve, CODE_WAIT_TIMEOUT, false))),
  ]).then((isReady) => {
    clearTimeout(timer);
    return isReady;
  });
  if (qTest && !isRender) {
    const all = lastWaits.get(container);
    const latest = Promise.all([all, waited]).then(ignore);
    lastWaits.set(container, latest);
    latest.then(() => lastWaits.get(container) === latest && lastWaits.delete(container));
  }
  return waited.then((isReady) => {
    if (isReady) {
      return run();
    }
    const error = new TypeError('Qwik: the code of this event never arrived');
    markQrlImportError(error, '');
    onStall(error);
    return undefined;
  });
};

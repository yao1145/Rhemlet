import { useCallback, useId, useLayoutEffect, useRef, useState } from 'react';
import type { LocalComponentContext } from '../../react/component-api';
import type { LocalSubmissionFieldsResult } from '../../local/types';
import { staticText, textAttr, useAuthorComponentRoot, useComponentView, useResetToken } from '../../react/component-utils';
import { defineLocalComponent } from '../../sdk/manifest';
import { LOCAL_COMPONENT_PROTOCOL, LOCAL_SDK_VERSION } from '../../sdk/version';
import type { ComponentNetwork } from '../../runtime-services/network';

/**
 * Official optional submit control. Reads one snapshot of the authored fields
 * and sends it through a host-enabled channel name without embedding endpoints.
 */
export const submitButtonDefinition = defineLocalComponent({
  id: 'reactive-md/submit-button',
  name: 'submit-button',
  version: LOCAL_SDK_VERSION,
  protocol: LOCAL_COMPONENT_PROTOCOL,
  form: 'leaf',
  props: {
    channel: { kind: 'string', static: true, required: true },
    fields: { kind: 'string', static: true, required: true },
    label: { kind: 'string', coerce: 'text' },
    disabled: { kind: 'boolean', dynamic: true, default: false },
  },
  structure: { rule: 'none', label: 'none' },
  rules: [
    { kind: 'nonempty', attribute: 'channel' },
    { kind: 'nonempty', attribute: 'fields' },
    { kind: 'dynamic-constraints', attributes: ['disabled'] },
  ],
  capabilities: { interactive: true, static: true, ssr: true, offline: true },
  styles: ['reactive-md/network.css'],
  authoring: {
    title: { en: 'Submit button', zh: '提交按钮' },
    description: {
      en: 'Send the selected fields to a channel the host enabled.',
      zh: '把所选字段提交到宿主开放的通道。',
    },
    category: 'action',
    insertText: '<submit-button channel="answers" fields="choice comment">',
  },
});

interface SubmitStatus {
  readonly tone: 'pending' | 'success' | 'warning' | 'error';
  readonly text: string;
  readonly field?: string;
}

/** Space-separated public binding names; null when empty or repeated. */
export function parseSubmissionFields(raw: string | undefined): string[] | null {
  if (raw === undefined) return null;
  const names = raw.trim().split(/\s+/).filter(Boolean);
  if (names.length === 0 || new Set(names).size !== names.length) return null;
  return names.some((name) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) ? null : names;
}

function supportsSubmit(network: ComponentNetwork | undefined, channel: string): network is ComponentNetwork {
  if (!network || !channel) return false;
  try { return network.supports(channel, 'submit'); } catch { return false; }
}

function createIdempotencyKey(): string {
  const crypto = globalThis.crypto;
  if (crypto?.randomUUID) return crypto.randomUUID();
  if (crypto?.getRandomValues) {
    return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');
  }
  return `submit-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

export function SubmitButtonView(context: LocalComponentContext) {
  const authorRoot = useAuthorComponentRoot(context);
  const { mode, visible, t } = useComponentView(context);
  const domId = useId();
  const network = context.services.network;
  const channel = typeof context.props.channel === 'string' ? context.props.channel.trim() : '';
  const fieldsProp = context.props.fields;
  const fields = typeof fieldsProp === 'string' ? parseSubmissionFields(fieldsProp) : null;
  const label = textAttr(context, 'label', t('Submit', '提交'));

  const [status, setStatus] = useState<SubmitStatus | null>(null);
  const busy = status?.tone === 'pending';
  const controller = useRef<AbortController | null>(null);
  const unconfirmed = useRef<{ key: string; signature: string } | null>(null);

  const resetPending = useCallback(() => {
    const pending = controller.current;
    controller.current = null;
    pending?.abort();
    unconfirmed.current = null;
    setStatus(null);
  }, []);

  useLayoutEffect(() => {
    unconfirmed.current = null;
    setStatus(null);
    return () => {
      const pending = controller.current;
      controller.current = null;
      pending?.abort();
    };
  }, [channel, fieldsProp, network, mode]);

  useResetToken(context, resetPending);

  if (mode === 'static') {
    return (
      <span {...authorRoot()} className="local-submit-button local-submit-button-static" data-rmd-static-submit="" aria-disabled="true" hidden={!visible || undefined}>
        {staticText(label)}
      </span>
    );
  }

  const unavailable = !channel
    ? t('This button has no submit channel.', '此按钮未配置提交通道。')
    : !fields
      ? t('List valid field names without duplicates.', '请填写有效且不重复的字段名。')
      : !supportsSubmit(network, channel)
        ? t('Submitting is not enabled for this channel.', '此通道未开放提交。')
        : undefined;

  const click = (): void => {
    if (!visible || context.disabled || controller.current || !fields || !supportsSubmit(network, channel)) return;
    let snapshot: LocalSubmissionFieldsResult;
    try {
      snapshot = context.runtime.readSubmissionFields?.(fields) ?? { ok: false, field: fields[0], reason: 'unavailable' };
    } catch {
      snapshot = { ok: false, field: fields[0], reason: 'unavailable' };
    }
    if (!snapshot.ok) {
      const { field, reason } = snapshot;
      const text = reason === 'required' ? t(`Field "${field}" is required.`, `字段“${field}”为必填项。`)
        : reason === 'invalid' ? t(`Field "${field}" has an invalid value.`, `字段“${field}”的值无效。`)
          : t(`Field "${field}" is unavailable.`, `无法读取字段“${field}”。`);
      setStatus({ tone: 'error', text, field });
      return;
    }

    const payload = snapshot.payload;
    const signature = JSON.stringify(payload);
    if (unconfirmed.current?.signature !== signature) unconfirmed.current = null;
    const key = unconfirmed.current?.key ?? createIdempotencyKey();
    const pending = new AbortController();
    controller.current = pending;
    setStatus({ tone: 'pending', text: t('Submitting…', '正在提交…') });

    void (async () => {
      let result: Awaited<ReturnType<ComponentNetwork['submit']>>;
      try {
        result = await network.submit(channel, payload, { signal: pending.signal, idempotencyKey: key });
      } catch {
        result = { ok: false, error: { code: 'transport', message: '' } };
      }
      if (controller.current !== pending) return;
      controller.current = null;

      if (result.ok) {
        unconfirmed.current = null;
        setStatus({ tone: 'success', text: t('Submitted.', '已提交。') });
        return;
      }
      const { code, message } = result.error;
      const detail = message.trim();
      if (code === 'cancelled') { setStatus(null); return; }
      if (code === 'unconfirmed') {
        unconfirmed.current = { key, signature };
        setStatus({
          tone: 'warning',
          text: t('Submission result is unconfirmed. Retry to send the same fields again.', '提交结果未确认。可手动重试同一组字段。'),
        });
        return;
      }
      if (code === 'transport') {
        setStatus({ tone: 'error', text: detail || t('The submission could not be sent.', '发送提交失败。') });
        return;
      }
      unconfirmed.current = null;
      const text = code === 'rejected' || code === 'invalid-data'
        ? detail ? t(`Submission was rejected: ${detail}`, `提交被拒绝：${detail}`) : t('Submission was rejected.', '提交被拒绝。')
        : t('Submitting is not enabled for this channel.', '此通道未开放提交。');
      setStatus({ tone: 'error', text });
    })();
  };

  const statusId = `${domId}-submit-status`;
  return (
    <div {...authorRoot()} className="local-submit-button-control" data-rmd-component="submit-button" data-field={status?.field} hidden={!visible || undefined}>
      <button type="button" className="md-button md-button-primary local-submit-button" disabled={context.disabled || busy || unavailable !== undefined} aria-busy={busy || undefined} aria-describedby={statusId} onClick={click}>
        {label}
      </button>
      <span id={statusId} className="local-submit-button-status" role="status" data-tone={unavailable ? 'error' : status?.tone ?? 'idle'}>
        {unavailable ?? status?.text ?? ''}
      </span>
    </div>
  );
}

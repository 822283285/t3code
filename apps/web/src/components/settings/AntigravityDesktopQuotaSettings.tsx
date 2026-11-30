import { useAtomValue } from "@effect/atom-react";
import {
  AuthProvidersManageScope,
  type EnvironmentId,
  type ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { usageLimitSourceError } from "@t3tools/shared/usageLimitsCopy";
import { T, useGT, useMessages, Var } from "gt-react";
import { useId, useState } from "react";

import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { antigravityQuotaBindingStatus } from "./AntigravityDesktopQuotaSettings.logic";
import { RedactedSensitiveText } from "./RedactedSensitiveText";
import { SettingsRow } from "./settingsLayout";

/**
 * Configures read-only desktop quota collection and explicit attribution to a CLI instance.
 * @param props (object) Environment whose Antigravity client is read, and whether editing is disabled.
 * @returns (React.JSX.Element) Settings rows with a reversible switch and account-confirmation dialog.
 */
export function AntigravityDesktopQuotaSettings({
  environmentId,
  readOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const setting = useEnvironmentSettings(
    environmentId,
    (settings) => settings.antigravityDesktopQuota,
  );
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const canWrite = useEnvironmentScope(environmentId, AuthProvidersManageScope) && !readOnly;
  const [bindingOpen, setBindingOpen] = useState(false);
  const source = config?.usageLimitSources?.find(
    (candidate) => candidate.kind === "antigravity-desktop",
  );
  const providers = config?.providers ?? [];
  const candidates = providers.filter(
    (provider) =>
      provider.driver === "antigravity" &&
      provider.enabled &&
      provider.auth.status !== "unauthenticated",
  );
  const email = source?.nativeAccountEmail;
  const mac = config?.environment.platform.os === "darwin";
  const status = antigravityQuotaBindingStatus(setting.binding, source, providers);
  const provider = providers.find(
    (candidate) => candidate.instanceId === setting.binding?.providerInstanceId,
  );
  const bindingStatus =
    status === "bound" && provider
      ? gt("Bound to {instance}", {
          instance: provider.displayName || provider.instanceId,
        })
      : status === "account-changed"
        ? gt("Desktop account changed. Confirm a new binding.")
        : status === "instance-account-mismatch"
          ? gt("The CLI instance uses a different account.")
          : status === "instance-missing"
            ? gt("The bound CLI instance is unavailable.")
            : status === "unverified"
              ? gt("Binding cannot be verified until the desktop account is available.")
              : gt("Unbound · shown separately in Usage → Limits");
  return (
    <>
      <SettingsRow
        title={gt("Antigravity desktop quota")}
        description={
          !mac
            ? gt("Requires a macOS environment.")
            : setting.enabled && !email && !source?.error
              ? gt("Open Antigravity on this Mac to read its current account.")
              : undefined
        }
        control={
          <Switch
            checked={setting.enabled}
            disabled={!canWrite || (!mac && !setting.enabled)}
            aria-label={gt("Collect Antigravity desktop quota")}
            onCheckedChange={(enabled) =>
              updateSettings({ antigravityDesktopQuota: { ...setting, enabled } })
            }
          />
        }
      />
      {setting.enabled ? (
        <SettingsRow
          title={gt("Desktop account")}
          description={
            (source ? usageLimitSourceError(source, messages) : undefined) || bindingStatus
          }
          control={
            <div className="flex flex-wrap items-center gap-2">
              {email ? (
                <RedactedSensitiveText
                  value={email}
                  ariaLabel={gt("Toggle account email visibility")}
                  revealTooltip={gt("Click to reveal email")}
                  hideTooltip={gt("Click to hide email")}
                />
              ) : null}
              {canWrite ? (
                <>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={!email || Boolean(source?.error) || candidates.length === 0}
                    onClick={() => setBindingOpen(true)}
                  >
                    <T>Bind CLI instance</T>
                  </Button>
                  {setting.binding ? (
                    <Button
                      size="xs"
                      variant="ghost"
                      onClick={() => updateSettings({ antigravityDesktopQuota: { enabled: true } })}
                    >
                      <T>Unbind</T>
                    </Button>
                  ) : null}
                </>
              ) : null}
            </div>
          }
        />
      ) : null}
      {bindingOpen && email && !source?.error && setting.enabled && canWrite ? (
        <BindAntigravityQuotaDialog
          key={email}
          email={email}
          providers={candidates}
          onClose={() => setBindingOpen(false)}
          onBind={(providerInstanceId) =>
            updateSettings(
              {
                antigravityDesktopQuota: { enabled: true, binding: { providerInstanceId, email } },
              },
              { onSaved: () => setBindingOpen(false) },
            )
          }
        />
      ) : null}
    </>
  );
}

/**
 * Requires an explicit CLI choice and same-account confirmation before saving attribution.
 * @param props (object) Current desktop email, Antigravity instances, and close/save callbacks.
 * @returns (React.JSX.Element) Confirmation dialog; known CLI account mismatches cannot be bound.
 */
function BindAntigravityQuotaDialog({
  email,
  providers,
  onClose,
  onBind,
}: {
  readonly email: string;
  readonly providers: readonly ServerProvider[];
  readonly onClose: () => void;
  readonly onBind: (instanceId: ProviderInstanceId) => void;
}) {
  const gt = useGT();
  const checkboxId = useId();
  const [selectedId, setSelectedId] = useState<ProviderInstanceId | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const selected = providers.find((provider) => provider.instanceId === selectedId);
  const mismatch = Boolean(
    selected?.auth.email && selected.auth.email.toLowerCase() !== email.toLowerCase(),
  );
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            <T>Bind desktop quota</T>
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label>
                <T>Antigravity CLI instance</T>
              </Label>
              <Select
                value={selectedId}
                onValueChange={(value) => {
                  setSelectedId(value);
                  setConfirmed(false);
                }}
              >
                <SelectTrigger aria-label={gt("Antigravity CLI instance")}>
                  <SelectValue placeholder={gt("Select an instance")} />
                </SelectTrigger>
                <SelectPopup>
                  {providers.map((provider) => (
                    <SelectItem key={provider.instanceId} value={provider.instanceId}>
                      {provider.displayName || provider.instanceId}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
            {mismatch ? (
              <p role="alert" className="text-sm text-destructive">
                <T>The CLI instance uses a different account.</T>
              </p>
            ) : null}
            <div className="flex items-start gap-2">
              <Checkbox
                id={checkboxId}
                checked={confirmed}
                disabled={!selected || mismatch}
                onCheckedChange={setConfirmed}
              />
              <Label htmlFor={checkboxId}>
                <T>
                  I confirm this CLI instance uses <Var>{email}</Var>.
                </T>
              </Label>
            </div>
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button
            disabled={!selected || !confirmed || mismatch}
            onClick={() => {
              if (selected && confirmed && !mismatch) onBind(selected.instanceId);
            }}
          >
            <T>Bind</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

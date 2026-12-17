import { T, useGT } from "gt-react";

import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function MobileAppSettingsRow() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  return (
    <SettingsRow
      {...searchableSetting("mobile-app")}
      description={gt`Connect to your server from your phone or tablet.`}
      control={
        <span className="text-xs text-muted-foreground">
          <T>Mobile app coming in v2</T>
        </span>
      }
    />
  );
}

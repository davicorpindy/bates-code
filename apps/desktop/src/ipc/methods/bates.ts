import {
  BatesDesktopViewIdSchema,
  BatesLocalAuthContextSchema,
  type BatesDesktopViewId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as BatesLocalToken from "../../backend/BatesLocalToken.ts";
import * as DesktopWindow from "../../window/DesktopWindow.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

export const getBatesLocalAuthContext = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.BATES_GET_LOCAL_AUTH_CONTEXT_CHANNEL,
  payload: Schema.Void,
  result: BatesLocalAuthContextSchema,
  handler: Effect.fn("desktop.ipc.bates.getLocalAuthContext")(function* () {
    const batesAuth = yield* BatesLocalToken.BatesLocalAuth;
    return yield* batesAuth.getLocalAuthContext();
  }),
});

export const makeNavigateBatesView = (
  dispatch?: (view: BatesDesktopViewId) => Effect.Effect<void, DesktopWindow.DesktopWindowError>,
) =>
  DesktopIpc.makeIpcMethod({
    channel: IpcChannels.BATES_NAVIGATE_VIEW_CHANNEL,
    payload: BatesDesktopViewIdSchema,
    result: BatesDesktopViewIdSchema,
    handler: Effect.fn("desktop.ipc.bates.navigateView")(function* (view) {
      if (dispatch) {
        yield* dispatch(view);
        return view;
      }
      const desktopWindow = yield* Effect.serviceOption(DesktopWindow.DesktopWindow);
      if (Option.isSome(desktopWindow)) {
        yield* desktopWindow.value.dispatchBatesNavigateView(view);
      }
      return view;
    }),
  });

export const navigateBatesView = makeNavigateBatesView();

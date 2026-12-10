import React, { useEffect, useState } from "react";
import ReactDOM from "react-dom/client";
import type { WidgetStatePayload } from "../../electron/widgetManager";
import { Widget2D } from "./Widget2D";
import { Widget3D } from "./Widget3D";
import { logger } from "../utils/logger";

const WidgetRoot: React.FC = () => {
	const [widgetState, setWidgetState] = useState<WidgetStatePayload | null>(
		null,
	);
	const [serverBaseUrl, setServerBaseUrl] = useState<string>("");

	useEffect(() => {
		const params = new URLSearchParams(window.location.search);
		const widgetId = params.get("widgetId");
		if (!widgetId) {
			logger.error("WidgetRoot", "Missing widgetId query parameter");
			return;
		}

		const init = async (): Promise<void> => {
			try {
				const [config, state] = await Promise.all([
					window.stickerdesk.getServerConfig(),
					window.stickerdesk.getWidgetState(widgetId),
				]);
				setServerBaseUrl(config.baseUrl);
				if (state) {
					logger.info("WidgetRoot", "Initialized widget", {
						widgetId,
						mode: state.mode,
						serverBaseUrl: config.baseUrl,
						locked: state.locked,
						clickThrough: state.clickThrough,
					});
					setWidgetState(state);
				} else {
					logger.error("WidgetRoot", "Widget state not found on init", {
						widgetId,
					});
				}
			} catch (err: unknown) {
				logger.error("WidgetRoot", "Failed to initialize widget", {
					widgetId,
					error: err instanceof Error ? err.message : String(err),
				});
			}
		};

		void init();

		const unsubscribe = window.stickerdesk.onWidgetStateUpdated(
			(updated) => {
				if (updated.id === widgetId) {
					logger.info("WidgetRoot", "Received widget state update", {
						widgetId: updated.id,
						mode: updated.mode,
						locked: updated.locked,
						clickThrough: updated.clickThrough,
						opacity: updated.opacity,
						settings: updated.settings,
					});
					setWidgetState(updated);
				}
			},
		);

		return unsubscribe;
	}, []);

	if (!widgetState || !serverBaseUrl) {
		return null;
	}

	return widgetState.mode === "3d" ? (
		<Widget3D widgetState={widgetState} serverBaseUrl={serverBaseUrl} />
	) : (
		<Widget2D widgetState={widgetState} serverBaseUrl={serverBaseUrl} />
	);
};

const rootEl = document.getElementById("widget-root");
if (!rootEl) {
	throw new Error("Missing #widget-root element in widget.html");
}

ReactDOM.createRoot(rootEl).render(
	<React.StrictMode>
		<WidgetRoot />
	</React.StrictMode>,
);

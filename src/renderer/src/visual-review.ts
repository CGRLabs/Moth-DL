import { connectVisualReview } from "@cgrlabs/visual-review-client";
import { createReactSourceAdapter } from "@cgrlabs/visual-review-client/react";

connectVisualReview({
  parentBridge: true,
  sourceMapAdapter: createReactSourceAdapter({ rootPrefix: "src/renderer" }),
  onError: (error) => console.warn("[Visual Review]", error.message),
});

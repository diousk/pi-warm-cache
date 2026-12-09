/** Native refreshes reuse before_provider_request but do not emit turn_start. */
export class NativeWarmingCoordinator {
  private nativeRequest = false;

  decide(ownsRoute: boolean): { action: "stop" } | undefined {
    // Also fence a refresh if a later extension overrides our stop decision.
    // If no refresh occurs, the next real turn clears this marker.
    this.nativeRequest = true;
    return ownsRoute ? { action: "stop" } : undefined;
  }

  onRealTurn(): void { this.nativeRequest = false; }
  isNativeRequest(): boolean { return this.nativeRequest; }

  status(ownsRoute: boolean): string {
    return ownsRoute
      ? "Warming owner: pi-warm-cache (native warming vetoed)"
      : "Warming owner: Pi policy; extension automatic warming inactive";
  }
}

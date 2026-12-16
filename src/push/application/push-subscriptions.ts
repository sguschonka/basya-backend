import { ApiError } from "../../application/api-error.js";
import type { AuthService } from "../../auth/auth.js";
import type { PushReference, PushSubscriptionInput } from "../contracts.js";
import { disable, status, subscribe } from "../subscriptions.js";

export class PushSubscriptionsService {
  constructor(
    private readonly auth: AuthService,
    private readonly publicKey: string | null,
  ) {}

  async config(token: string) {
    await this.auth.account(token);
    return { enabled: this.publicKey !== null, publicKey: this.publicKey };
  }

  status(token: string, endpoint: string | null) {
    return this.auth.asOwner(token, (tx, owner) =>
      status(tx, owner.id, endpoint),
    );
  }

  enable(token: string, input: PushSubscriptionInput) {
    return this.auth.asOwnerExclusive(token, (tx, owner, hash) => {
      if (this.publicKey === null)
        throw new ApiError(503, "PUSH_DISABLED", 120);
      return subscribe(tx, owner.id, hash, input);
    });
  }

  disable(token: string, reference: PushReference) {
    return this.auth.asOwnerExclusive(token, (tx, owner) =>
      disable(tx, owner.id, reference),
    );
  }
}

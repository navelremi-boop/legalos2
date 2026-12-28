import { useState, type SubmitEvent } from "react";
import {
  ErrorMessage,
  Field,
  PrimaryButton,
  SecondaryButton,
  TextInput,
} from "@/components/onboarding/FormControls";
import { OnboardingShell } from "@/components/onboarding/OnboardingShell";
import { SaisieCode } from "@/onboarding/SaisieCode";
import { EcranConnexion } from "@/onboarding/EcranConnexion";
import { contenuConnexion } from "@/onboarding/etatsConnexion";
import { messageConnexion } from "@/onboarding/codeConnexion";
import {
  connexion,
  DEFAULT_INSTANCE_URL,
  normalizeInstanceUrl,
  verifierTotp,
  verifierCodeSecours,
} from "@/lib/auth/client";
import { fr } from "@/lib/fr";
import type { ResultatOuverture } from "@/lib/session/ouvrirSession";
import { loadAccountEmail } from "@/lib/session/storage";
import { TEXTE_SANS_JETON_DURABLE } from "@/lib/session/textesSession";

type Step = "instance" | "connexion" | "totp" | "revoque";

type FirstLaunchFlowProps = {
  initialInstanceUrl: string;
  /** Pourquoi la connexion est demandée (session refusée, trousseau illisible, effacement inachevé). */
  avis: string | null;
  /** Ouvre la session : l'écran change si elle s'ouvre, sinon la phrase rendue s'affiche ici. */
  onOuvrir: (connexion: {
    instance: string;
    email: string;
    jetonAcces: string;
    jetonRefresh: string;
    motDePasse: string;
  }) => Promise<ResultatOuverture>;
  /** Demande l'effacement du poste, avec sa confirmation. */
  onEffacer: () => void;
};

export function FirstLaunchFlow({ initialInstanceUrl, avis, onOuvrir, onEffacer }: FirstLaunchFlowProps) {
  const [step, setStep] = useState<Step>("instance");
  const [instanceUrl, setInstanceUrl] = useState(initialInstanceUrl);
  const [email, setEmail] = useState(() => loadAccountEmail() ?? "");
  /** Gardé jusqu'à l'ouverture de la session : le Rust en tire le vérificateur du verrou. */
  const [password, setPassword] = useState("");
  const [nomAppareil, setNomAppareil] = useState("");
  const [sessionToken, setSessionToken] = useState<string | null>(null);
  const [codeTotp, setCodeTotp] = useState("");
  const [secours, setSecours] = useState(false);
  const [codeSecours, setCodeSecours] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [effacementOffert, setEffacementOffert] = useState(false);

  const retourConnexion = (message: string | null) => {
    setPassword("");
    setSessionToken(null);
    setCodeTotp("");
    setCodeSecours("");
    setSecours(false);
    setError(message);
    setEffacementOffert(false);
    setStep("connexion");
  };

  const finishWithTokens = async (accessToken: string, refreshToken: string, url: string) => {
    const resultat = await onOuvrir({
      instance: url,
      email: email.trim(),
      jetonAcces: accessToken,
      jetonRefresh: refreshToken,
      motDePasse: password,
    });
    // Le code de double authentification est consommé : un nouvel essai repart des identifiants.
    if (!resultat.ok) {
      retourConnexion(resultat.message);
      setEffacementOffert(resultat.effacementOffert);
    }
  };

  const handleInstanceSubmit = (event: SubmitEvent) => {
    event.preventDefault();
    const form = event.currentTarget as HTMLFormElement;
    const fromForm = new FormData(form).get("instanceUrl");
    const raw =
      typeof fromForm === "string" && fromForm.trim() !== "" ? fromForm : instanceUrl;
    const normalized = normalizeInstanceUrl(raw);
    setInstanceUrl(normalized);
    setError(null);
    setStep("connexion");
  };

  const handleConnexionSubmit = async (event: SubmitEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setEffacementOffert(false);
    const url = normalizeInstanceUrl(instanceUrl);
    const result = await connexion(url, {
      email: email.trim(),
      password,
      nom_appareil: nomAppareil.trim(),
    });

    if (!result.ok) {
      setBusy(false);
      if (result.error.message === "Poste révoqué") {
        retourConnexion(null);
        setStep("revoque");
        return;
      }
      setError(messageConnexion(result.error.message));
      return;
    }

    const { data } = result;
    if (data.totp_requis) {
      setBusy(false);
      if (!data.session_token) {
        setError(
          "Double authentification requise mais le serveur n’a pas fourni de session. Contactez l’administrateur de l’instance.",
        );
        return;
      }
      setSessionToken(data.session_token);
      setStep("totp");
      return;
    }

    if (!data.access_token) {
      setBusy(false);
      setError("Connexion refusée : jeton d’accès manquant dans la réponse du serveur.");
      return;
    }
    if (!data.refresh_token) {
      setBusy(false);
      setError(TEXTE_SANS_JETON_DURABLE);
      return;
    }

    await finishWithTokens(data.access_token, data.refresh_token, url);
    setBusy(false);
  };

  const handleTotpSubmit = async (event: SubmitEvent) => {
    event.preventDefault();
    if (sessionToken === null) {
      setError("Session expirée. Recommencez la connexion.");
      setStep("connexion");
      return;
    }
    setBusy(true);
    setError(null);
    const url = normalizeInstanceUrl(instanceUrl);
    const result = await verifierTotp(url, {
      session_token: sessionToken,
      code_totp: codeTotp.trim(),
    });

    if (!result.ok) {
      setBusy(false);
      setError(result.error.message);
      return;
    }

    await finishWithTokens(result.data.access_token, result.data.refresh_token, url);
    setBusy(false);
  };

  const handleSecoursSubmit = async (event: SubmitEvent) => {
    event.preventDefault();
    if (sessionToken === null) {
      setError("Session expirée. Recommencez la connexion.");
      setStep("connexion");
      return;
    }
    setBusy(true);
    setError(null);
    const url = normalizeInstanceUrl(instanceUrl);
    const result = await verifierCodeSecours(url, {
      session_token: sessionToken,
      code: codeSecours.trim(),
    });
    if (!result.ok) {
      setBusy(false);
      setError(result.error.message);
      return;
    }
    await finishWithTokens(result.data.access_token, result.data.refresh_token, url);
    setBusy(false);
  };

  if (step === "revoque") {
    return (
      <div className="h-screen">
        <EcranConnexion
          etat="revoque"
          onContinuer={() => {
            setStep("instance");
          }}
        />
      </div>
    );
  }

  const annonce =
    avis !== null ? (
      <p className="message-info mb-4" role="status" data-testid="connexion-avis">
        {fr(avis)}
      </p>
    ) : null;

  if (step === "instance") {
    return (
      <OnboardingShell
        title="Connexion à votre cabinet"
        subtitle="Indiquez l’adresse de l’instance LEGAL OS de votre cabinet."
      >
        <form onSubmit={handleInstanceSubmit}>
          {annonce}
          {error !== null ? <ErrorMessage message={error} /> : null}
          <p className="mb-4" role="status" data-testid="connexion-chiffrement">
            <b>{fr(contenuConnexion("chiffrement").alerte?.titre ?? "")}</b>
            {" "}
            {fr(contenuConnexion("chiffrement").alerte?.texte ?? "")}
          </p>
          <Field
            id="instance-url"
            label="Adresse de l’instance"
            hint="Exemple : https://legalos.votre-cabinet.fr"
          >
            <TextInput
              id="instance-url"
              name="instanceUrl"
              type="text"
              inputMode="url"
              autoComplete="url"
              required
              value={instanceUrl}
              placeholder={DEFAULT_INSTANCE_URL}
              onChange={(event) => {
                setInstanceUrl(event.target.value);
              }}
            />
          </Field>
          <PrimaryButton type="submit" disabled={busy}>
            {fr("Continuer quand même")}
          </PrimaryButton>
        </form>
      </OnboardingShell>
    );
  }

  if (step === "connexion") {
    return (
      <OnboardingShell
        title="Identifiants"
        subtitle="Connectez ce poste à l’instance et enregistrez-le dans le registre des postes."
      >
        <form onSubmit={(event) => void handleConnexionSubmit(event)}>
          {error !== null ? <ErrorMessage message={error} /> : null}
          <p className="mb-4 text-[length:var(--font-size-meta)] text-graphite">
            {fr(`Instance : ${normalizeInstanceUrl(instanceUrl)}`)}
          </p>
          <Field id="email" label="Adresse e-mail">
            <TextInput
              id="email"
              name="email"
              type="email"
              autoComplete="username"
              required
              value={email}
              onChange={(event) => {
                setEmail(event.target.value);
              }}
            />
          </Field>
          <Field id="password" label="Mot de passe">
            <TextInput
              id="password"
              name="password"
              type="password"
              autoComplete="current-password"
              required
              value={password}
              onChange={(event) => {
                setPassword(event.target.value);
              }}
            />
          </Field>
          <Field id="nom-appareil" label="Nom de ce poste" hint="Visible dans le registre des postes du cabinet.">
            <TextInput
              id="nom-appareil"
              name="nomAppareil"
              type="text"
              autoComplete="off"
              required
              value={nomAppareil}
              placeholder="Poste de Me Dupont"
              onChange={(event) => {
                setNomAppareil(event.target.value);
              }}
            />
          </Field>
          <div className="flex flex-col gap-2">
            <PrimaryButton type="submit" disabled={busy}>
              {busy ? fr("Connexion…") : fr("Se connecter")}
            </PrimaryButton>
            <SecondaryButton
              disabled={busy}
              onClick={() => {
                retourConnexion(null);
                setStep("instance");
              }}
            >
              {fr("Modifier l’adresse de l’instance")}
            </SecondaryButton>
            {effacementOffert ? (
              <button
                type="button"
                className="bouton bouton--danger w-full"
                data-testid="effacer-poste"
                disabled={busy}
                onClick={onEffacer}
              >
                {fr("Effacer les données de ce poste")}
              </button>
            ) : null}
          </div>
        </form>
      </OnboardingShell>
    );
  }

  return (
    <OnboardingShell
      title="Double authentification"
      subtitle="Saisissez le code à six chiffres de votre application d’authentification."
    >
      <form onSubmit={(event) => void (secours ? handleSecoursSubmit(event) : handleTotpSubmit(event))}>
        {error !== null ? <ErrorMessage message={error} /> : null}
        {secours ? (
          <Field id="code-secours" label="Code de secours">
            <TextInput
              id="code-secours"
              name="codeSecours"
              type="text"
              autoComplete="one-time-code"
              required
              value={codeSecours}
              onChange={(event) => {
                setCodeSecours(event.target.value);
              }}
            />
          </Field>
        ) : (
          <SaisieCode valeur={codeTotp} onChange={setCodeTotp} />
        )}
        <div className="flex flex-col gap-2">
          <PrimaryButton type="submit" disabled={busy || (!secours && codeTotp.length !== 6)}>
            {busy ? fr("Vérification…") : fr("Vérifier")}
          </PrimaryButton>
          <SecondaryButton
            disabled={busy}
            onClick={() => {
              setSecours((actuel) => !actuel);
              setError(null);
            }}
          >
            {fr(secours ? "Utiliser l’application d’authentification" : "Utiliser un code de secours")}
          </SecondaryButton>
          <SecondaryButton
            disabled={busy}
            onClick={() => {
              retourConnexion(null);
            }}
          >
            {fr("Retour")}
          </SecondaryButton>
        </div>
      </form>
    </OnboardingShell>
  );
}

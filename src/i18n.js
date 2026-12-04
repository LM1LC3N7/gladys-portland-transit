// -----------------------------------------------------------------------------
// Every text the integration writes, in English and French: the device names
// and summaries (in the language of the configuration), the status and the
// test button (both languages, Gladys picks). Times are shown in Portland
// time; the texts of the service (stop names, signs, alerts) stay in
// English, the only language of the web services.
// -----------------------------------------------------------------------------

import { TIME_ZONE } from './constants.js';

const TEXTS = {
  en: {
    noDeparture: 'No predicted departure',
    nextIn: ({ label, minutes }) => `next: ${label} in ${minutes} min`,
    noAlert: 'No alert',
    noNext: ({ clock }) => `No predicted departure (read ${clock})`,
    noSecond: ({ clock }) => `No following departure (read ${clock})`,
    departsIn: ({ label, minutes, clock }) => `${label} in ${minutes} min (${clock})`,
    due: ({ label, clock }) => `${label} due (${clock})`,
    delayed: 'service uncertain',
    scheduled: 'scheduled time',
    moreAlerts: ({ count }) => (count === 1 ? '1 more alert' : `${count} more alerts`),
    routeLabel: ({ route }) => `Route ${route}`,
    stopDefault: ({ id }) => `Portland stop ${id}`,
    stopNamed: ({ name }) => `${name} (stop)`,
    nextFeature: 'Next departure',
    secondFeature: 'Following departure',
    departuresFeature: 'Predicted departures (30 min)',
    summaryFeature: 'Departures',
    alertsFeature: 'Alerts in effect',
    alertTextFeature: 'Alert',
  },
  fr: {
    noDeparture: 'Aucun départ prévu',
    nextIn: ({ label, minutes }) => `prochain : ${label} dans ${minutes} min`,
    noAlert: 'Aucune alerte',
    noNext: ({ clock }) => `Aucun départ prévu (lu à ${clock})`,
    noSecond: ({ clock }) => `Aucun départ suivant (lu à ${clock})`,
    departsIn: ({ label, minutes, clock }) => `${label} dans ${minutes} min (${clock})`,
    due: ({ label, clock }) => `${label} à l'approche (${clock})`,
    delayed: 'service incertain',
    scheduled: 'horaire théorique',
    moreAlerts: ({ count }) => (count === 1 ? '1 autre alerte' : `${count} autres alertes`),
    routeLabel: ({ route }) => `Ligne ${route}`,
    stopDefault: ({ id }) => `Arrêt de Portland ${id}`,
    stopNamed: ({ name }) => `${name} (arrêt)`,
    nextFeature: 'Prochain départ',
    secondFeature: 'Départ suivant',
    departuresFeature: 'Départs prévus (30 min)',
    summaryFeature: 'Départs',
    alertsFeature: 'Alertes en cours',
    alertTextFeature: 'Alerte',
  },
};

export function t(language, key, params = {}) {
  const text = (TEXTS[language] ?? TEXTS.en)[key];
  return typeof text === 'function' ? text(params) : text;
}

function parts(ms) {
  return Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: TIME_ZONE,
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(new Date(ms))
      .map((p) => [p.type, p.value]),
  );
}

/** The hour and minute in Portland time, `"02:05"` (summaries). */
export function formatClock(ms) {
  if (!Number.isFinite(ms)) return '?';
  const p = parts(ms);
  return `${p.hour}:${p.minute}`;
}

const MONTHS = {
  en: ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'],
  fr: [
    'janv.',
    'févr.',
    'mars',
    'avr.',
    'mai',
    'juin',
    'juil.',
    'août',
    'sept.',
    'oct.',
    'nov.',
    'déc.',
  ],
};

/** A time in Portland time: "Dec 4, 12:47 PT" / "4 déc., 12 h 47 (heure de Portland)". */
export function formatTime(ms, language) {
  if (!Number.isFinite(ms)) return '?';
  const p = parts(ms);
  const month = Number(p.month);
  if (language === 'fr') {
    return `${Number(p.day)} ${MONTHS.fr[month - 1]}, ${p.hour} h ${p.minute} (heure de Portland)`;
  }
  return `${MONTHS.en[month - 1]} ${Number(p.day)}, ${p.hour}:${p.minute} PT`;
}

const ERRORS = {
  stop_invalid: {
    en: 'is not a stop id (digits only, e.g. 8989)',
    fr: "n'est pas un identifiant d'arrêt (chiffres seulement, ex. 8989)",
  },
  stop_twice: {
    en: 'names a stop already watched in another slot: ignored',
    fr: 'nomme un arrêt déjà suivi dans un autre emplacement : ignoré',
  },
  routes_invalid: {
    en: 'holds an invalid route (route numbers only, comma separated, e.g. 20, 90)',
    fr: 'contient une ligne invalide (numéros de ligne seulement, séparés par des virgules, ex. 20, 90)',
  },
  routes_too_many: { en: 'names more than 8 routes', fr: 'nomme plus de 8 lignes' },
  name_invalid: {
    en: 'is invalid (60 characters at most, no control character)',
    fr: 'est invalide (60 caractères au plus, sans caractère de contrôle)',
  },
  refresh: {
    en: 'must be a whole number of seconds between 30 and 600 (60 used)',
    fr: 'doit être un nombre entier de secondes entre 30 et 600 (60 utilisé)',
  },
  budget: {
    en: 'must be a whole number between 5000 and 1000000 (10000 used)',
    fr: 'doit être un nombre entier entre 5000 et 1000000 (10000 utilisé)',
  },
  key_invalid: {
    en: 'is not an AppID (letters and digits only): not used',
    fr: "n'est pas un AppID (lettres et chiffres seulement) : non utilisé",
  },
};

/** "Field stop1_id is ..." in both languages. */
export function configErrors(errors) {
  const line = (lang) =>
    errors
      .map(
        (e) =>
          `${lang === 'fr' ? 'Le champ' : 'Field'} ${e.field} ${ERRORS[e.code]?.[lang] ?? e.code}`,
      )
      .join('; ');
  return { en: line('en'), fr: line('fr') };
}

const FAILURES = {
  network: { en: 'the web services could not be reached', fr: 'services web injoignables' },
  timeout: {
    en: 'the web services did not answer in time',
    fr: "les services web n'ont pas répondu à temps",
  },
  rate: {
    en: 'the web services asked to slow down (429)',
    fr: 'les services web demandent de ralentir (429)',
  },
  server: { en: 'server error of the web services', fr: 'erreur du serveur des services web' },
  http: {
    en: 'unexpected answer from the web services',
    fr: 'réponse inattendue des services web',
  },
  api_error: {
    en: 'the web services refused the request',
    fr: 'les services web ont refusé la requête',
  },
  format: { en: 'answer not readable', fr: 'réponse illisible' },
  too_big: { en: 'answer too large', fr: 'réponse trop grande' },
  unreadable: {
    en: 'the web services send items that cannot be read (their format may have changed), nothing published',
    fr: 'les services web envoient des éléments illisibles (leur format a peut-être changé), rien publié',
  },
  no_date: {
    en: 'the answer carries no usable time, nothing published',
    fr: "la réponse n'a pas d'heure utilisable, rien publié",
  },
  stale: {
    en: 'the answer is an old one (its own time is far from its Date, or it repeats the previous one), nothing published',
    fr: 'la réponse est ancienne (son heure est loin de sa date HTTP, ou elle répète la précédente), rien publié',
  },
  clock: {
    en: 'the time of the answer differs from the clock of this machine (set the clock of the machine, or a cache serves an old answer): nothing published',
    fr: "l'heure de la réponse diffère de l'horloge de cette machine (réglez l'horloge de la machine, ou un cache sert une vieille réponse) : rien publié",
  },
  stop_missing: {
    en: 'the web services do not know this stop id: check it (asked again in 30 min)',
    fr: "les services web ne connaissent pas cet identifiant d'arrêt : vérifiez-le (redemandé dans 30 min)",
  },
  not_reported: {
    en: 'the web services say the arrivals of this stop or of one of its routes are not reported now (e.g. snow and ice), nothing published',
    fr: "les services web disent que les passages de cet arrêt ou d'une de ses lignes ne sont pas annoncés en ce moment (neige, verglas…), rien publié",
  },
  no_key: {
    en: 'no AppID in the configuration',
    fr: 'aucun AppID dans la configuration',
  },
  key_refused: {
    en: 'the web services refused the AppID: nothing is sent with it until it changes or the button "Show the last read / retry the AppID" succeeds',
    fr: "les services web ont refusé l'AppID : plus rien n'est envoyé avec lui tant qu'il ne change pas ou que le bouton « Voir la dernière lecture / réessayer l'AppID » ne réussit pas",
  },
  budget: {
    en: 'the daily budget of the AppID is spent (setting "Daily budget")',
    fr: "le budget quotidien de l'AppID est épuisé (réglage « Budget quotidien »)",
  },
  paused: { en: 'not read (pause)', fr: 'non lu (pause)' },
};

export function failure(kind, status, lang) {
  const text = FAILURES[kind]?.[lang] ?? FAILURES.http[lang];
  const full =
    status && ['http', 'server', 'api_error'].includes(kind) ? `${text} (HTTP ${status})` : text;
  return full.charAt(0).toUpperCase() + full.slice(1);
}

/** The bilingual messages of the status and the test button. */
export const M = {
  starting: {
    en: 'Starting: the first read comes shortly.',
    fr: 'Démarrage : la première lecture arrive sous peu.',
  },
  configRetry: ({ seconds }) => ({
    en: `The configuration could not be read from Gladys; next try in ${seconds} s.`,
    fr: `La configuration n'a pas pu être lue dans Gladys ; nouvel essai dans ${seconds} s.`,
  }),
  noWatch: {
    en: 'No valid stop: fill in a stop id (e.g. 8989).',
    fr: "Aucun arrêt valide : renseignez un identifiant d'arrêt (ex. 8989).",
  },
  busy: {
    en: 'A read is in progress: press again in a few seconds.',
    fr: 'Une lecture est en cours : appuyez de nouveau dans quelques secondes.',
  },
};

const SERVICE = {
  arrivals: { en: 'Arrivals', fr: 'Passages' },
  alerts: { en: 'Alerts', fr: 'Alertes' },
  key: { en: 'AppID', fr: 'AppID' },
};
export const serviceName = (service, lang) => SERVICE[service][lang];

/** The device name: the name typed, else the name of the service, else its id. */
export function watchLabel(watch, language, name = null) {
  if (watch.name) return watch.name;
  if (name) return t(language, 'stopNamed', { name });
  return t(language, 'stopDefault', { id: watch.id });
}

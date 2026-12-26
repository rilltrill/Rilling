import type { Sport } from '../types';

/*
 * How labels are matched
 * ----------------------
 * Every source spells the same sport differently: "TrailRun" (Strava API), "Trail Run" (Strava
 * export, English account), "Traillauf" (German account), "trail_running" (Garmin GPX),
 * "HKWorkoutActivityTypeRunning" (Apple). So a label is first broken into lower-case words without
 * accents ("Sortie à vélo" -> sortie, a, velo; "EBikeRide" -> e, bike, ride), and then:
 *
 *  1. the words glued together are looked up in WHOLE_LABELS, for labels that only mean something
 *     as a whole ("Workout", "Course à pied", bare "Trail");
 *  2. otherwise the individual words (plus the glued form, so "Snow Shoe" finds "snowshoe") are
 *     tested against the word lists below, in an order that lets the more specific word win:
 *     virtual/indoor and other-sport words first, then cycling, running, hiking, walking.
 *
 * Whole words are compared, never substrings: "Langlauf" (cross-country skiing) contains "lauf"
 * (run), and "Crunches" contains "run".
 *
 * The non-English vocabulary covers the languages most Strava exports come in (German, French,
 * Spanish, Dutch, Italian, Portuguese). An unknown label is not an error: it yields undefined and
 * the engine guesses the sport from speed.
 */

function wordSet(words: string): ReadonlySet<string> {
  return new Set(words.split(/\s+/).filter((w) => w !== ''));
}

/**
 * Activities that did not happen where their coordinates say, or happened nowhere at all:
 * virtual platforms (Zwift & co.) attach the coordinates of a fictional or far-away course, and
 * treadmill/trainer sessions sometimes carry a few metres of indoor GPS drift. None of it may
 * claim territory, so all of it is 'other', whatever the underlying sport.
 */
const NOT_ON_REAL_GROUND = wordSet(`
  indoor treadmill trainer hometrainer stationary spinning spin zwift peloton rouvy ergometer
  laufband rollentrainer tapis cinta rodillo esteira passadeira loopband rulli
`);

/** Words that decide the matter on their own: whatever else the label says, it is not for us. */
const OTHER_SPORT = wordSet(`
  swim swimming swimrun ski skiing skimo snowboard snowboarding skate skating skateboard
  skateboarding rollerski row rowing rower canoe canoeing kayak kayaking paddle paddling
  paddleboarding sup surf surfing kitesurf kitesurfing windsurf windsurfing wakeboarding
  wakesurfing sail sailing boating rafting diving snorkeling water aqua
  climbing bouldering mountaineering
  yoga pilates barre stretching meditation breathwork
  golf tennis padel pickleball badminton squash racquetball racket
  soccer football basketball volleyball handball rugby cricket hockey baseball softball lacrosse
  boxing kickboxing wrestling judo karate dance dancing gymnastics archery fencing bowling curling
  crossfit hiit highintensityintervaltraining elliptical stepper stair stairs
  weight weights weightlifting strength gym aerobics cardio
  fishing hunting gliding paragliding skydiving snowmobiling sledding
  motorcycling motorcycle motorbike motocross driving drive car flying flight
  horse horseback equestrian wheelchair
  triathlon duathlon multisport transition
  schwimmen skifahren skitour skilanglauf langlauf snowboarden rudern kanu klettern bouldern
  krafttraining fussball eislaufen eislauf inlineskaten tanzen reiten surfen segeln
  natation nage aviron escalade musculation voile equitation danse patinage
  natacion nadar esqui remo escalada pesas piragua vela equitacion baile patinaje futbol
  zwemmen zwemsessie schaatsen roeien klimmen krachttraining kajakken kanoen zeilen paardrijden
  dansen voetbal skien langlaufen
  nuoto sci canottaggio arrampicata pesi equitazione danza pattinaggio calcio
  natacao esquiar canoagem musculacao equitacao danca patinacao futebol pesos
`);

/** One-word spellings of "trail run". */
const TRAIL_RUN = wordSet(`
  trailrun trailrunning trailrunnen traillauf trailloop berglauf fellrun fellrunning skyrunning
  ultratrail
`);

/** Together with a running word these make it a trail run ("Carrera de montaña"). */
const TRAIL_QUALIFIER = wordSet(`
  trail trails fell mountain berg montagne sentier sentiers montana sendero senderos montagna
  sentiero sentieri montanha trilha trilhas trilho trilhos
`);

const RUN = wordSet(`
  run runs running runner jog jogging footing
  lauf laufen joggen strassenlauf
  carrera correr
  hardloopsessie hardlopen hardloop
  corsa
  corrida
`);

const RIDE = wordSet(`
  ride rides cycling cycle bike biking bicycle mtb ebike ebiking emtb cyclocross bmx
  velomobile handcycle handcycling handbike
  radfahrt radfahren fahrrad rad radtour rennrad rennradfahrt mountainbike mountainbiken velomobil
  velo vtt vae vttae cyclisme
  bici bicicleta ciclismo ciclista velomovil
  rit fiets fietsen fietsrit fietstocht wielrennen bikerit ebikerit mountainbikerit gravelrit
  velomobiel
  bicicletta pedalata
  pedalada velomovel
`);

const HIKE = wordSet(`
  hike hikes hiking snowshoe snowshoeing trek trekking backpacking
  wanderung wandern bergwanderung schneeschuhwanderung schneeschuhwandern
  randonnee rando raquettes
  senderismo excursion excursionismo raquetas
  wandeltocht bergwandeling sneeuwschoenwandelen
  escursione escursionismo ciaspolata ciaspole
  trilha trilho
`);

const WALK = wordSet(`
  walk walks walking stroll
  spaziergang spazieren gehen
  marche promenade
  caminata caminar paseo
  wandeling wandelen
  camminata camminare passeggiata
  caminhada caminhar
`);

/**
 * Labels that are only meaningful as the complete label. "Training" alone is a gym session, but as
 * one word of "Run training" it must not decide anything; "Trail" alone is how French Strava
 * accounts spell a trail run, but "Trail ride" is a ride.
 */
const WHOLE_LABELS: ReadonlyMap<string, Sport> = wholeLabelMap({
  run: ['Course à pied'],
  'trail-run': ['Trail'],
  ride: ['Gravel', 'Gravel-Fahrt', 'Sortie gravel', 'Sortie en gravel', 'Giro in gravel', 'Pedal'],
  other: [
    'Workout',
    'Training',
    'Exercise',
    'Fitness',
    'Fitness Equipment',
    'Fitness Gaming',
    'Cross Training',
    'Core Training',
    'Step Training',
    'Functional Training',
    'Flexibility',
    'Cooldown',
    'Warm Up',
    'Mind And Body',
    'Preparation And Recovery',
    'Play',
    'Jump Rope',
    'Tai Chi',
    'Martial Arts',
    'Mixed Martial Arts',
    'Track And Field',
    'Disc Sports',
    'Snow Sports',
    'Rock Climb',
    'Tactical',
    'Jumpmaster',
    'E-Sports',
    'Entraînement',
    'Entrenamiento',
    'Allenamento',
    'Treino',
  ],
});

/** Keys are the labels' words glued together, exactly as `sportFromLabel` looks them up. */
function wholeLabelMap(labels: Partial<Record<Sport, readonly string[]>>): Map<string, Sport> {
  const map = new Map<string, Sport>();
  for (const [sport, list] of Object.entries(labels) as [Sport, readonly string[]][]) {
    for (const label of list) map.set(words(label).join(''), sport);
  }
  return map;
}

/**
 * Strava's older GPX exports write its internal activity-type number into `<type>` instead of a
 * word. Only the four codes below are known reliably; any other number tells us nothing.
 */
const STRAVA_GPX_TYPE_CODES: Readonly<Record<number, Sport>> = {
  1: 'ride',
  4: 'hike',
  9: 'run',
  10: 'walk',
};

/** Split a label into lower-case ASCII words: accents removed, camelCase and punctuation split. */
function words(label: string): string[] {
  return (
    label
      // "é" becomes "e" + a combining accent, which the next line removes.
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/ß/g, 'ss')
      // camelCase boundaries: "TrailRun" -> "Trail Run", "EBikeRide" -> "E Bike Ride".
      .replace(/([a-z\d])([A-Z])/g, '$1 $2')
      .replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
      .toLowerCase()
      .split(/[^a-z\d]+/)
      .filter((w) => w !== '')
  );
}

function hasAny(tokens: readonly string[], set: ReadonlySet<string>): boolean {
  for (const t of tokens) if (set.has(t)) return true;
  return false;
}

/**
 * Map whatever a file or API calls the activity type onto our small set of sports.
 * Understands, at least: Strava API `sport_type`/`type` values ("Run", "TrailRun", "VirtualRun",
 * "Walk", "Hike", "Ride", "GravelRide", "EBikeRide"...), Strava export display names ("Trail Run",
 * "E-Bike Ride"...) in the common account languages, GPX `<type>` values (words such as "running",
 * and Strava's numeric codes), TCX `Sport` attributes ("Running", "Biking", "Other"), FIT sport
 * names, and Apple's `HKWorkoutActivityTypeRunning` family.
 *
 * Returns undefined when the label is missing or says nothing useful (the engine then guesses from
 * speed). Returns 'other' for labels that are clearly a different sport (swim, ski, yoga...).
 */
export function sportFromLabel(label: string | number | null | undefined): Sport | undefined {
  if (label === null || label === undefined) return undefined;
  if (typeof label === 'number') return STRAVA_GPX_TYPE_CODES[label];
  if (typeof label !== 'string') return undefined;
  // Measured after trimming: padding around a label (a value indented over several lines, a
  // fixed-width column) says nothing about the label itself.
  const trimmed = label.trim();
  // Labels are short; anything long is free text that ended up in the wrong field.
  if (trimmed.length > 200) return undefined;
  if (/^\d+$/.test(trimmed)) return STRAVA_GPX_TYPE_CODES[Number(trimmed)];

  const tokens = words(trimmed.replace(/^HKWorkoutActivityType/i, ''));
  // Garmin Connect tags some of its type keys at the end: "_ws" on winter sports ("snow_shoe_ws",
  // "skate_skiing_ws") and "_v2" on revised ones ("tennis_v2"). The tag is not part of the sport's
  // name, and left in it keeps "snow shoe" from being recognised as "snowshoe" further down.
  const lastToken = tokens[tokens.length - 1];
  if (tokens.length > 1 && (lastToken === 'ws' || lastToken === 'v2')) tokens.pop();
  if (tokens.length === 0) return undefined;
  const glued = tokens.join('');

  const whole = WHOLE_LABELS.get(glued);
  if (whole !== undefined) return whole;

  // The glued form lets "Snow Shoe", "Hand Cycle" or "multi_sport" find their one-word entries.
  if (tokens.length > 1) tokens.push(glued);

  // "Virtual", "Virtuelle", "Virtuale", "Virtueel"...: the same stem in every language we cover.
  if (tokens.some((t) => t.startsWith('virtu')) || hasAny(tokens, NOT_ON_REAL_GROUND)) {
    return 'other';
  }
  if (hasAny(tokens, OTHER_SPORT)) return 'other';
  if (hasAny(tokens, TRAIL_RUN)) return 'trail-run';
  // Cycling before running: riders also say "run" ("a downhill run"), never the reverse.
  if (hasAny(tokens, RIDE)) return 'ride';
  if (hasAny(tokens, RUN)) return hasAny(tokens, TRAIL_QUALIFIER) ? 'trail-run' : 'run';
  if (hasAny(tokens, HIKE)) return 'hike';
  if (hasAny(tokens, WALK)) return 'walk';
  return undefined;
}

/* FIT profile numbers used below (enum `sport` and enum `sub_sport` of the FIT SDK). */
const FIT_SPORT_GENERIC = 0;
const FIT_SPORT_RUNNING = 1;
const FIT_SPORT_CYCLING = 2;
const FIT_SPORT_WALKING = 11;
const FIT_SPORT_HIKING = 17;
const FIT_SPORT_E_BIKING = 21;
const FIT_SPORT_SNOWSHOEING = 35;
/** 254 is the enum value "all" and 255 the "no value" filler of a FIT enum field. */
const FIT_SPORT_ALL = 254;
const FIT_SUB_SPORT_TRAIL = 3;
/**
 * Sub-sports that mean the session did not move over real ground (see NOT_ON_REAL_GROUND):
 * 1 treadmill, 5 spin, 6 indoor_cycling, 27 indoor_walking, 45 indoor_running, 58 virtual_activity.
 */
const FIT_SUB_SPORT_NOT_ON_REAL_GROUND: ReadonlySet<number> = new Set([1, 5, 6, 27, 45, 58]);

/**
 * FIT `sport` enum (and `sub_sport` for trail running) to our sports.
 *
 * - generic (0), a missing value and the fillers 254/255 say nothing: undefined.
 * - running -> 'run', or 'trail-run' with sub-sport trail; cycling and e-biking -> 'ride';
 *   walking -> 'walk'; hiking and snowshoeing -> 'hike' (the same choices as for labels).
 * - any of those with a treadmill / indoor / virtual sub-sport -> 'other'.
 * - every other sport number -> 'other'.
 */
export function sportFromFit(sport: number | undefined, subSport?: number): Sport | undefined {
  if (typeof sport !== 'number' || !Number.isInteger(sport)) return undefined;
  if (sport <= FIT_SPORT_GENERIC || sport >= FIT_SPORT_ALL) return undefined;

  let onGround: Sport;
  switch (sport) {
    case FIT_SPORT_RUNNING:
      onGround = subSport === FIT_SUB_SPORT_TRAIL ? 'trail-run' : 'run';
      break;
    case FIT_SPORT_CYCLING:
    case FIT_SPORT_E_BIKING:
      onGround = 'ride';
      break;
    case FIT_SPORT_WALKING:
      onGround = 'walk';
      break;
    case FIT_SPORT_HIKING:
    case FIT_SPORT_SNOWSHOEING:
      onGround = 'hike';
      break;
    default:
      return 'other';
  }
  return typeof subSport === 'number' && FIT_SUB_SPORT_NOT_ON_REAL_GROUND.has(subSport)
    ? 'other'
    : onGround;
}

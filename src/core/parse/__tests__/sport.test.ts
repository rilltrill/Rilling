import { describe, expect, it } from 'vitest';
import type { Sport } from '../../types';
import { ALL_SPORTS } from '../../types';
import { sportFromFit, sportFromLabel } from '../sport';

type Expected = Sport | undefined;

/** One `it` per group, one assertion per label, with the label in the failure message. */
function expectLabels(table: Record<string, Expected>): void {
  for (const [label, sport] of Object.entries(table)) {
    expect(sportFromLabel(label), `sportFromLabel(${JSON.stringify(label)})`).toBe(sport);
  }
}

describe('sportFromLabel: Strava API sport_type / type', () => {
  it('maps the foot sports', () => {
    expectLabels({
      Run: 'run',
      TrailRun: 'trail-run',
      Walk: 'walk',
      Hike: 'hike',
      Snowshoe: 'hike',
    });
  });

  it('maps every kind of real-world cycling to ride', () => {
    expectLabels({
      Ride: 'ride',
      GravelRide: 'ride',
      MountainBikeRide: 'ride',
      EBikeRide: 'ride',
      EMountainBikeRide: 'ride',
      Velomobile: 'ride',
      Handcycle: 'ride',
    });
  });

  it('maps virtual activities to other: their coordinates are fictional', () => {
    expectLabels({
      VirtualRun: 'other',
      VirtualRide: 'other',
      VirtualRow: 'other',
    });
  });

  it('maps wheelchair and every remaining sport_type to other', () => {
    const others = [
      'Wheelchair',
      'AlpineSki',
      'BackcountrySki',
      'Badminton',
      'Basketball',
      'Canoeing',
      'Cricket',
      'Crossfit',
      'Dance',
      'Elliptical',
      'Golf',
      'HighIntensityIntervalTraining',
      'IceSkate',
      'InlineSkate',
      'Kayaking',
      'Kitesurf',
      'NordicSki',
      'Padel',
      'Pickleball',
      'Pilates',
      'Racquetball',
      'RockClimbing',
      'RollerSki',
      'Rowing',
      'Sail',
      'Skateboard',
      'Snowboard',
      'Soccer',
      'Squash',
      'StairStepper',
      'StandUpPaddling',
      'Surfing',
      'Swim',
      'TableTennis',
      'Tennis',
      'Volleyball',
      'WeightTraining',
      'Windsurf',
      'Workout',
      'Yoga',
    ];
    for (const label of others) expect(sportFromLabel(label), label).toBe('other');
  });
});

describe('sportFromLabel: Strava export display names', () => {
  it('English', () => {
    expectLabels({
      Run: 'run',
      'Trail Run': 'trail-run',
      Walk: 'walk',
      Hike: 'hike',
      Ride: 'ride',
      'Mountain Bike Ride': 'ride',
      'Gravel Ride': 'ride',
      'E-Bike Ride': 'ride',
      'E-Mountain Bike Ride': 'ride',
      'Virtual Ride': 'other',
      'Virtual Run': 'other',
      Swim: 'other',
      'Weight Training': 'other',
      'Alpine Ski': 'other',
      'Nordic Ski': 'other',
      'Stand Up Paddling': 'other',
      'Rock Climb': 'other',
      'Stair-Stepper': 'other',
      'Ice Skate': 'other',
      'Football (Soccer)': 'other',
      HIIT: 'other',
      Workout: 'other',
    });
  });

  it('German', () => {
    expectLabels({
      Lauf: 'run',
      Traillauf: 'trail-run',
      'Trail-Lauf': 'trail-run',
      Spaziergang: 'walk',
      Wanderung: 'hike',
      Radfahrt: 'ride',
      'Mountainbike-Fahrt': 'ride',
      'Gravel-Fahrt': 'ride',
      'E-Bike-Fahrt': 'ride',
      'Virtuelle Radfahrt': 'other',
      'Virtueller Lauf': 'other',
      Schwimmen: 'other',
      Krafttraining: 'other',
      Training: 'other',
      // "Langlauf" is cross-country skiing although it ends in "lauf" (run).
      Skilanglauf: 'other',
      Langlauf: 'other',
      Laufband: 'other',
      Fußball: 'other',
    });
  });

  it('French', () => {
    expectLabels({
      'Course à pied': 'run',
      Trail: 'trail-run',
      Marche: 'walk',
      Randonnée: 'hike',
      'Sortie à vélo': 'ride',
      Vélo: 'ride',
      'Sortie VTT': 'ride',
      'Sortie à vélo électrique': 'ride',
      'Sortie gravel': 'ride',
      'Sortie à vélo virtuelle': 'other',
      'Course à pied virtuelle': 'other',
      Natation: 'other',
      Musculation: 'other',
      Entraînement: 'other',
      'Ski de randonnée': 'other',
      Raquettes: 'hike',
    });
  });

  it('Spanish', () => {
    expectLabels({
      Carrera: 'run',
      'Carrera de montaña': 'trail-run',
      'Carrera por senderos': 'trail-run',
      Caminata: 'walk',
      Senderismo: 'hike',
      Excursión: 'hike',
      Bicicleta: 'ride',
      'Vuelta ciclista': 'ride',
      'Bicicleta de montaña': 'ride',
      'Paseo en bici': 'ride',
      'Bicicleta virtual': 'other',
      'Carrera virtual': 'other',
      Natación: 'other',
      'Entrenamiento con pesas': 'other',
      Entrenamiento: 'other',
    });
  });

  it('Dutch', () => {
    expectLabels({
      Hardloopsessie: 'run',
      Trailrun: 'trail-run',
      Wandeling: 'walk',
      Hike: 'hike',
      Rit: 'ride',
      Fietsrit: 'ride',
      Mountainbikerit: 'ride',
      'E-bikerit': 'ride',
      'Virtuele rit': 'other',
      'Virtuele hardloopsessie': 'other',
      Zwemmen: 'other',
      Krachttraining: 'other',
    });
  });

  it('Italian', () => {
    expectLabels({
      Corsa: 'run',
      'Corsa su sentiero': 'trail-run',
      Camminata: 'walk',
      Escursione: 'hike',
      'Giro in bici': 'ride',
      Pedalata: 'ride',
      'Giro in mountain bike': 'ride',
      'Pedalata virtuale': 'other',
      'Corsa virtuale': 'other',
      Nuoto: 'other',
      Allenamento: 'other',
    });
  });

  it('Portuguese', () => {
    expectLabels({
      Corrida: 'run',
      'Corrida em trilha': 'trail-run',
      Caminhada: 'walk',
      Trilha: 'hike',
      Pedalada: 'ride',
      'Volta de bicicleta': 'ride',
      'Pedalada virtual': 'other',
      'Corrida virtual': 'other',
      Natação: 'other',
      Musculação: 'other',
      Treino: 'other',
    });
  });
});

describe('sportFromLabel: GPX <type>', () => {
  it('maps the words common exporters write', () => {
    expectLabels({
      running: 'run',
      run: 'run',
      trail_running: 'trail-run',
      walking: 'walk',
      hiking: 'hike',
      cycling: 'ride',
      biking: 'ride',
      // Garmin Connect is more specific.
      street_running: 'run',
      track_running: 'run',
      ultra_run: 'run',
      treadmill_running: 'other',
      indoor_running: 'other',
      virtual_run: 'other',
      road_biking: 'ride',
      mountain_biking: 'ride',
      gravel_cycling: 'ride',
      e_bike_mountain: 'ride',
      e_bike_fitness: 'ride',
      cyclocross: 'ride',
      indoor_cycling: 'other',
      virtual_ride: 'other',
      casual_walking: 'walk',
      speed_walking: 'walk',
      lap_swimming: 'other',
      open_water_swimming: 'other',
      strength_training: 'other',
      indoor_cardio: 'other',
      resort_skiing_snowboarding_ws: 'other',
      stand_up_paddleboarding: 'other',
      stair_climbing: 'other',
      multi_sport: 'other',
    });
  });

  it("maps Strava's numeric type codes, as strings or numbers", () => {
    expectLabels({ '9': 'run', '1': 'ride', '10': 'walk', '4': 'hike', ' 9 ': 'run' });
    expect(sportFromLabel(9)).toBe('run');
    expect(sportFromLabel(1)).toBe('ride');
    expect(sportFromLabel(10)).toBe('walk');
    expect(sportFromLabel(4)).toBe('hike');
  });

  it('gives undefined for numeric codes it does not know', () => {
    for (const code of ['0', '2', '3', '5', '16', '99', '123456', '-1', '9.5']) {
      expect(sportFromLabel(code), code).toBeUndefined();
    }
    for (const code of [0, 2, 5, 99, -1, 9.5, NaN, Infinity]) {
      expect(sportFromLabel(code), String(code)).toBeUndefined();
    }
  });
});

describe('sportFromLabel: TCX Sport attribute', () => {
  it('maps Running and Biking and treats Other as "not stated"', () => {
    expectLabels({ Running: 'run', Biking: 'ride', Other: undefined });
  });
});

describe('sportFromLabel: Apple HKWorkoutActivityType', () => {
  it('maps the outdoor movement types', () => {
    expectLabels({
      HKWorkoutActivityTypeRunning: 'run',
      HKWorkoutActivityTypeWalking: 'walk',
      HKWorkoutActivityTypeHiking: 'hike',
      HKWorkoutActivityTypeCycling: 'ride',
      HKWorkoutActivityTypeHandCycling: 'ride',
    });
  });

  it('maps everything else to other, except the type literally called Other', () => {
    // The complete HKWorkoutActivityType list, minus the five above and "Other".
    const others = [
      'AmericanFootball',
      'Archery',
      'AustralianFootball',
      'Badminton',
      'Barre',
      'Baseball',
      'Basketball',
      'Bowling',
      'Boxing',
      'CardioDance',
      'Climbing',
      'Cooldown',
      'CoreTraining',
      'Cricket',
      'CrossCountrySkiing',
      'CrossTraining',
      'Curling',
      'Dance',
      'DanceInspiredTraining',
      'DiscSports',
      'DownhillSkiing',
      'Elliptical',
      'EquestrianSports',
      'Fencing',
      'Fishing',
      'FitnessGaming',
      'Flexibility',
      'FunctionalStrengthTraining',
      'Golf',
      'Gymnastics',
      'Handball',
      'HighIntensityIntervalTraining',
      'Hockey',
      'Hunting',
      'JumpRope',
      'Kickboxing',
      'Lacrosse',
      'MartialArts',
      'MindAndBody',
      'MixedCardio',
      'MixedMetabolicCardioTraining',
      'PaddleSports',
      'Pickleball',
      'Pilates',
      'Play',
      'PreparationAndRecovery',
      'Racquetball',
      'Rowing',
      'Rugby',
      'Sailing',
      'SkatingSports',
      'SnowSports',
      'Snowboarding',
      'Soccer',
      'SocialDance',
      'Softball',
      'Squash',
      'StairClimbing',
      'Stairs',
      'StepTraining',
      'SurfingSports',
      'SwimBikeRun',
      'Swimming',
      'TableTennis',
      'TaiChi',
      'Tennis',
      'TrackAndField',
      'TraditionalStrengthTraining',
      'Transition',
      'UnderwaterDiving',
      'Volleyball',
      'WaterFitness',
      'WaterPolo',
      'WaterSports',
      'WheelchairRunPace',
      'WheelchairWalkPace',
      'Wrestling',
      'Yoga',
    ];
    for (const name of others) {
      const label = `HKWorkoutActivityType${name}`;
      expect(sportFromLabel(label), label).toBe('other');
    }
    expect(sportFromLabel('HKWorkoutActivityTypeOther')).toBeUndefined();
  });
});

describe('sportFromLabel: FIT sport names', () => {
  it('maps the names of the FIT sport enum', () => {
    expectLabels({
      generic: undefined,
      running: 'run',
      cycling: 'ride',
      e_biking: 'ride',
      walking: 'walk',
      hiking: 'hike',
      snowshoeing: 'hike',
      swimming: 'other',
      fitness_equipment: 'other',
      training: 'other',
      transition: 'other',
      cross_country_skiing: 'other',
      alpine_skiing: 'other',
      rowing: 'other',
      mountaineering: 'other',
      multisport: 'other',
      paddling: 'other',
      motorcycling: 'other',
      horseback_riding: 'other',
      inline_skating: 'other',
      rock_climbing: 'other',
      stand_up_paddleboarding: 'other',
      wheelchair_push_run: 'other',
      wheelchair_push_walk: 'other',
      hiit: 'other',
    });
  });
});

describe('sportFromLabel: normalisation', () => {
  it('ignores case, spaces, hyphens, underscores and accents', () => {
    for (const label of [
      'Trail Run',
      'trail run',
      'TRAIL RUN',
      'TrailRun',
      'trailrun',
      'trail-run',
      'trail_run',
      '  Trail   Run  ',
      'Trail.Run',
      'trail/run',
    ]) {
      expect(sportFromLabel(label), label).toBe('trail-run');
    }
    for (const label of ['Randonnée', 'randonnee', 'RANDONNÉE', 'Randonne\u0301e']) {
      expect(sportFromLabel(label), label).toBe('hike');
    }
    for (const label of [
      'E-Bike Ride',
      'EBikeRide',
      'ebike ride',
      'e_bike_ride',
      'E Bike Ride',
      'eBike Ride',
    ]) {
      expect(sportFromLabel(label), label).toBe('ride');
    }
    for (const label of ['Snowshoe', 'Snow Shoe', 'snow-shoe', 'SNOWSHOE']) {
      expect(sportFromLabel(label), label).toBe('hike');
    }
  });

  it('splits camelCase after a run of capitals', () => {
    expectLabels({ XCSki: 'other', MTBRide: 'ride', HIITWorkout: 'other', VTTElectrique: 'ride' });
  });

  it('matches whole words only', () => {
    expectLabels({
      // contain "run", "ride", "walk", "hike", "lauf" as substrings
      Crunches: undefined,
      Brunch: undefined,
      Pride: undefined,
      Bride: undefined,
      Walkman: undefined,
      Shrike: undefined,
      Verlauf: undefined,
    });
  });

  it('lets the more specific word win when a label combines several', () => {
    expectLabels({
      'Indoor Run': 'other',
      'Treadmill run': 'other',
      'Indoor Cycling': 'other',
      'Nordic Walking': 'walk',
      'Morning Run': 'run',
      'Evening trail run': 'trail-run',
      'Mountain run': 'trail-run',
      'Bike commute': 'ride',
      'Run training': 'run',
      'Aqua jogging': 'other',
      'Horse ride': 'other',
      'Motorcycle ride': 'other',
      'Trail ride': 'ride',
      'Hike / Walk': 'hike',
      'Randonnée à vélo': 'ride',
      // Riders say "run" and "carrera" (race) too.
      'Downhill MTB run': 'ride',
      'Carrera ciclista': 'ride',
    });
  });

  it('returns undefined for labels that are missing, empty or say nothing', () => {
    expect(sportFromLabel(undefined)).toBeUndefined();
    expect(sportFromLabel(null)).toBeUndefined();
    expectLabels({
      '': undefined,
      '   ': undefined,
      '-': undefined,
      '?': undefined,
      Other: undefined,
      other: undefined,
      Generic: undefined,
      Unknown: undefined,
      Activity: undefined,
      Sport: undefined,
      Sonstiges: undefined,
      Autre: undefined,
      Otro: undefined,
      Lunch: undefined,
      跑步: undefined,
    });
    expect(sportFromLabel('run '.repeat(100))).toBeUndefined();
  });

  it('never throws and only returns known sports for arbitrary input', () => {
    const inputs: unknown[] = [
      true,
      false,
      {},
      [],
      () => 1,
      Symbol('x'),
      12n,
      '\u0000',
      '💨',
      'a'.repeat(5000),
    ];
    for (const input of inputs) {
      let result: Expected;
      expect(() => {
        result = sportFromLabel(input as string);
      }).not.toThrow();
      expect(result === undefined || ALL_SPORTS.includes(result)).toBe(true);
    }
  });
});

describe('sportFromFit', () => {
  it('maps the main sports', () => {
    expect(sportFromFit(1)).toBe('run');
    expect(sportFromFit(2)).toBe('ride');
    expect(sportFromFit(11)).toBe('walk');
    expect(sportFromFit(17)).toBe('hike');
  });

  it('treats generic, missing and filler values as "not stated"', () => {
    expect(sportFromFit(0)).toBeUndefined();
    expect(sportFromFit(0, 3)).toBeUndefined();
    expect(sportFromFit(undefined)).toBeUndefined();
    expect(sportFromFit(undefined, 3)).toBeUndefined();
    expect(sportFromFit(254)).toBeUndefined(); // "all"
    expect(sportFromFit(255)).toBeUndefined(); // FIT's "no value" byte
    expect(sportFromFit(-1)).toBeUndefined();
    expect(sportFromFit(1.5)).toBeUndefined();
    expect(sportFromFit(NaN)).toBeUndefined();
    expect(sportFromFit(null as unknown as undefined)).toBeUndefined();
  });

  it('uses the sub-sport to tell trail runs from road runs', () => {
    expect(sportFromFit(1, 3)).toBe('trail-run');
    expect(sportFromFit(1, 0)).toBe('run'); // generic
    expect(sportFromFit(1, 2)).toBe('run'); // street
    expect(sportFromFit(1, 4)).toBe('run'); // track
    expect(sportFromFit(1, 59)).toBe('run'); // obstacle
    expect(sportFromFit(1, 67)).toBe('run'); // ultra
    expect(sportFromFit(1, undefined)).toBe('run');
  });

  it('maps treadmill, indoor and virtual sessions to other', () => {
    expect(sportFromFit(1, 1)).toBe('other'); // treadmill
    expect(sportFromFit(1, 45)).toBe('other'); // indoor_running
    expect(sportFromFit(1, 58)).toBe('other'); // virtual_activity
    expect(sportFromFit(2, 6)).toBe('other'); // indoor_cycling
    expect(sportFromFit(2, 58)).toBe('other'); // virtual_activity
    expect(sportFromFit(2, 5)).toBe('other'); // spin
    expect(sportFromFit(11, 27)).toBe('other'); // indoor_walking
  });

  it('keeps every outdoor kind of cycling as ride', () => {
    for (const sub of [0, 7, 8, 9, 10, 11, 12, 13, 46, 47, 48, 49]) {
      expect(sportFromFit(2, sub), `sub_sport ${sub}`).toBe('ride');
    }
  });

  it('follows the label mapping for e-biking and snowshoeing', () => {
    expect(sportFromFit(21)).toBe('ride'); // e_biking, like "EBikeRide"
    expect(sportFromFit(21, 58)).toBe('other');
    expect(sportFromFit(35)).toBe('hike'); // snowshoeing, like "Snowshoe"
  });

  it('maps every other sport number to other', () => {
    for (const sport of [
      3, 4, 5, 6, 10, 12, 13, 14, 15, 16, 18, 19, 22, 25, 31, 37, 53, 62, 64, 65, 66, 84, 100,
    ]) {
      expect(sportFromFit(sport), `sport ${sport}`).toBe('other');
      expect(sportFromFit(sport, 3), `sport ${sport}`).toBe('other');
    }
  });
});

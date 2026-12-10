import { z } from 'zod';

// Raw TomTom shapes. Everything is optional and unknown keys pass, so a field TomTom drops or
// adds never breaks parsing; features and routes are parsed one by one.

const Coordinate = z.tuple([z.number(), z.number()]).rest(z.unknown());

export const IncidentFeature = z.looseObject({
  type: z.string().nullish(),
  geometry: z
    .looseObject({
      type: z.string().nullish(),
      // Point: [lon, lat]; LineString: [[lon, lat], ...].
      coordinates: z.union([Coordinate, z.array(Coordinate)]).nullish(),
    })
    .nullish(),
  properties: z
    .looseObject({
      id: z.string().nullish(),
      iconCategory: z.union([z.number(), z.string()]).nullish(),
      magnitudeOfDelay: z.union([z.number(), z.string()]).nullish(),
      events: z
        .array(
          z.looseObject({
            description: z.string().nullish(),
            code: z.number().nullish(),
            iconCategory: z.union([z.number(), z.string()]).nullish(),
          }),
        )
        .nullish(),
      startTime: z.string().nullish(),
      endTime: z.string().nullish(),
      from: z.string().nullish(),
      to: z.string().nullish(),
      // v5 names; Orbis uses lengthInMeters and delayInSeconds.
      length: z.number().nullish(),
      lengthInMeters: z.number().nullish(),
      delay: z.number().nullish(),
      delayInSeconds: z.number().nullish(),
      roadNumbers: z.array(z.string()).nullish(),
      timeValidity: z.string().nullish(),
      probabilityOfOccurrence: z.string().nullish(),
      numberOfReports: z.number().nullish(),
      lastReportTime: z.string().nullish(),
    })
    .nullish(),
});
export type IncidentFeature = z.infer<typeof IncidentFeature>;

export const IncidentsAnswer = z.looseObject({ incidents: z.array(z.unknown()).nullish() });

const LatLon = z.looseObject({ latitude: z.number(), longitude: z.number() });

export const RouteSummary = z.looseObject({
  lengthInMeters: z.number().nullish(),
  travelTimeInSeconds: z.number().nullish(),
  trafficDelayInSeconds: z.number().nullish(),
  trafficLengthInMeters: z.number().nullish(),
  departureTime: z.string().nullish(),
  arrivalTime: z.string().nullish(),
  noTrafficTravelTimeInSeconds: z.number().nullish(),
  historicTrafficTravelTimeInSeconds: z.number().nullish(),
  liveTrafficIncidentsTravelTimeInSeconds: z.number().nullish(),
});

export const RouteSection = z.looseObject({
  startPointIndex: z.number().nullish(),
  endPointIndex: z.number().nullish(),
  sectionType: z.string().nullish(),
  simpleCategory: z.string().nullish(),
  effectiveSpeedInKmh: z.number().nullish(),
  delayInSeconds: z.number().nullish(),
  magnitudeOfDelay: z.number().nullish(),
});

export const Route = z.looseObject({
  summary: RouteSummary.nullish(),
  legs: z.array(z.looseObject({ points: z.array(z.unknown()).nullish() })).nullish(),
  sections: z.array(z.unknown()).nullish(),
});

export const RouteAnswer = z.looseObject({ routes: z.array(z.unknown()).nullish() });

export const CopyrightsCaption = z.looseObject({ copyrightsCaption: z.string().nullish() });

export { LatLon };

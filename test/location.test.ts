import { describe, expect, it } from 'vitest';
import { LocationError, Postcodes, splitPlaceName } from '../src/location/postcodes.js';
import { createLogger } from '../src/util/logger.js';

describe('splitPlaceName', () => {
  it('splits the area off a place name', () => {
    expect(splitPlaceName('Testtown, Testshire')).toEqual({
      name: 'Testtown',
      hints: ['Testshire'],
    });
    expect(splitPlaceName('Newtown (Testshire)')).toEqual({
      name: 'Newtown',
      hints: ['Testshire'],
    });
    expect(splitPlaceName('Stoke-on-Test & Testby')).toEqual({
      name: 'Stoke-on-Test & Testby',
      hints: [],
    });
    expect(splitPlaceName('Testford 2, East, Testshire')).toEqual({
      name: 'Testford 2',
      hints: ['East', 'Testshire'],
    });
  });
});

/** A Postcodes whose every call gets `body`, and the URLs it asked for. */
function answering(body: unknown, status = 200) {
  const calls: URL[] = [];
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  const postcodes = new Postcodes({
    fetch: (input) => {
      calls.push(new URL(input instanceof Request ? input.url : input));
      return Promise.resolve(new Response(text, { status }));
    },
    logger: createLogger({ level: 'error', sink: () => undefined }),
  });
  return { postcodes, calls };
}

const place = (county_unitary: string, country = 'England', lat = 52.6) => ({
  name_1: 'Testport',
  county_unitary,
  region: 'Test Region',
  country,
  latitude: lat,
  longitude: -1.2,
});

describe('Postcodes.lookup', () => {
  const testports = {
    result: [place('Isle of Test'), place('Testshire'), place('Testmouthshire', 'Wales')],
  };

  it.each([
    ['Testport, Testshire', 'Testport, Testshire'],
    ['Testport, Testshire, UK', 'Testport, Testshire'],
    ['Testport, Testshire, England', 'Testport, Testshire'],
    ['Testport (Testshire), U.K.', 'Testport, Testshire'],
    ['Testport, Somewhere Else, Testshire', 'Testport, Testshire'],
    ['Testport, Wales', 'Testport, Testmouthshire'],
    ['Testport, United Kingdom', 'Testport, Isle of Test'],
    ['Testport', 'Testport, Isle of Test'],
  ])('picks the place that fits "%s" best', async (query, label) => {
    expect((await answering(testports).postcodes.lookup(query)).label).toBe(label);
  });

  const sized = (name_1: string, local_type: string, county: string, more = {}) => ({
    ...place(county),
    name_1,
    local_type,
    ...more,
  });
  const label = async (result: unknown, query: string) =>
    (await answering({ result }).postcodes.lookup(query)).label;

  // Smallest first: postcodes.io doesn't put the best-known place at the top.
  const testfords = [
    sized('Testford', 'Hamlet', 'Northtestshire'),
    sized('Testford Bridge', 'City', 'Bridgeshire'),
    sized('Testford', 'Village', 'Westtestshire'),
    sized('Testford', 'Town', 'Testshire', { district_borough: 'South Testing' }),
  ];

  it('prefers the town to a hamlet of the same name listed first', async () => {
    const exact = testfords.filter((p) => p.name_1 === 'Testford');
    expect(await label(exact, 'Testford')).toBe('Testford, Testshire');
    expect(await label(exact, 'testford, UK')).toBe('Testford, Testshire');
    expect(await label(exact, 'Testford, Northtestshire')).toBe('Testford, Northtestshire');
    expect(await label(exact, 'Testford (South Testing)')).toBe('Testford, Testshire');
  });

  it('prefers, of two towns, the one its district is named after', async () => {
    const towns = [
      sized('Testham', 'Town', 'Southshire', { district_borough: 'Otherthorne' }),
      sized('Testham', 'Town', 'Eastshire', { district_borough: 'Testham' }),
    ];
    expect(await label(towns, 'Testham')).toBe('Testham, Eastshire');
    expect(await label([...towns].reverse(), 'Testham')).toBe('Testham, Eastshire');
    // The county still decides when it is given, and size still comes first.
    expect(await label(towns, 'Testham, Southshire')).toBe('Testham, Southshire');
    const city = sized('Testham', 'City', 'Northshire');
    expect(await label([...towns, city], 'Testham')).toBe('Testham, Northshire');
  });

  it('prefers a city starting with the name, and an exact name to any other match', async () => {
    expect(await label(testfords, 'Testford')).toBe('Testford Bridge, Bridgeshire');
    const partial = sized('New Testby', 'City', 'Testshire');
    expect(await label([partial, sized('Testby', 'Hamlet', 'Testshire')], 'Testby')).toBe(
      'Testby, Testshire',
    );
  });

  it('asks postcodes.io for every match, not just the first few', async () => {
    const { postcodes, calls } = answering({ result: testfords });
    await postcodes.lookup('Testford');
    expect(calls[0]?.searchParams.get('limit')).toBe('100');
  });

  it('lists the choices when the area fits none of several places', async () => {
    for (const query of ['Testford, Elsewhere', 'Testford, Elsewhere, England']) {
      const error: unknown = await label(testfords, query).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(LocationError);
      expect(error).toMatchObject({ kind: 'not_found' });
      expect((error as LocationError).message).toContain('Testford, Testshire');
    }
  });

  it('uses the only place of that name when the area is a historic county', async () => {
    expect(await label([sized('Testing', 'Town', 'Testing')], 'Testing, Oldshire')).toBe(
      'Testing, Testing',
    );
  });

  it('takes a curly apostrophe and asks with a straight one', async () => {
    const { postcodes, calls } = answering({ result: [place('Testshire')] });
    await postcodes.lookup('King\u2019s Testport');
    await postcodes.lookup("King's Testport");
    expect(calls.map((u) => u.searchParams.get('q'))).toEqual(["King's Testport"]);
  });

  it.each(['TT1 1AA', 'TT1', 'Testport'])(
    'says the service failed, not "not found", when the answer for %s is unreadable',
    async (query) => {
      for (const body of ['<html>', {}, { result: 'nope' }, { result: [{ name: 1 }] }]) {
        await expect(answering(body).postcodes.lookup(query)).rejects.toMatchObject({
          kind: 'upstream',
        });
      }
      await expect(answering({}, 404).postcodes.lookup(query)).rejects.toMatchObject({
        kind: 'not_found',
      });
      await expect(answering({ result: null }).postcodes.lookup(query)).rejects.toMatchObject({
        kind: 'not_found',
      });
    },
  );

  it('keeps the readable places when one record is broken', async () => {
    const { postcodes } = answering({ result: [{ name_1: 7 }, place('Testshire')] });
    expect((await postcodes.lookup('Testport')).label).toBe('Testport, Testshire');
  });
});

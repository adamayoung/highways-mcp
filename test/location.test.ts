import { describe, expect, it } from 'vitest';
import { Postcodes, splitPlaceName } from '../src/location/postcodes.js';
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

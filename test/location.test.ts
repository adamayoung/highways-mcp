import { describe, expect, it } from 'vitest';
import { splitPlaceName } from '../src/location/postcodes.js';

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

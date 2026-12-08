import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { DataFields, tableRows } from "../../src/DataFields.js";

describe("tableRows", () => {
  it("finds a list of records, directly or as a field", () => {
    expect(tableRows([{ a: 1 }, { a: 2 }])).toHaveLength(2);
    expect(tableRows({ total: 2, items: [{ a: 1 }, { a: 2 }] })).toHaveLength(2);
  });
  it("is undefined for anything that is not a list of records", () => {
    expect(tableRows({ a: 1 })).toBeUndefined();
    expect(tableRows([1, 2])).toBeUndefined();
    expect(tableRows([])).toBeUndefined();
    expect(tableRows("x")).toBeUndefined();
  });
});

describe("DataFields: Fields | Table | JSON", () => {
  afterEach(cleanup);

  it("offers Table only for a list of records, and draws it as a table", () => {
    render(
      <DataFields
        testId="d"
        value={{
          items: [
            { name: "a", n: 1 },
            { name: "b", n: 2 },
          ],
        }}
      />,
    );
    const group = screen.getByRole("group", { name: "View data as" });
    expect(group.querySelectorAll("button")).toHaveLength(3);
    fireEvent.click(screen.getByRole("button", { name: "Table" }));
    const headers = [...document.querySelectorAll("th")].map((th) => th.textContent);
    expect(headers).toEqual(["name", "n"]);
    expect(document.querySelectorAll("tbody tr")).toHaveLength(2);
  });

  it("has no Table for a plain object, and JSON shows the text", () => {
    render(<DataFields testId="d" value={{ message: "hi" }} />);
    expect(screen.queryByRole("button", { name: "Table" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "JSON" }));
    expect(document.querySelector("pre")!.textContent).toContain('"message": "hi"');
  });
});
